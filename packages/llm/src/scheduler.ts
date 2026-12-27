import type { SlotId } from './client.ts';

export type TaskPriority = 'HIGH' | 'NORMAL' | 'LOW';

export type LogicalSlotRole = 'writer' | 'showrunner' | 'assistant' | 'chat';

const DEFAULT_TOTAL_SLOTS = 3;

/** Physical `id_slot` for a logical role on a server started with `-np totalSlots`. */
export function resolvePhysicalSlot(role: LogicalSlotRole, totalSlots: number): number {
  if (totalSlots <= 1) return 0;
  if (totalSlots === 2) return role === 'writer' || role === 'assistant' ? 0 : 1;
  if (role === 'writer') return 0;
  if (role === 'showrunner') return 1;
  return role === 'chat' && totalSlots >= 4 ? 3 : 2;
}

export class PreemptedError extends Error {
  constructor(message = 'Task preempted by higher-priority slot request') {
    super(message);
    this.name = 'PreemptedError';
  }
}

/** Name a logical `role` (preferred) or a legacy physical `slotId`. */
export type ScheduledTaskOptions = (
  | { role: LogicalSlotRole; slotId?: never; unpinned?: never }
  | { slotId: SlotId | number; role?: never; unpinned?: never }
  /** Holds capacity but no physical slot, for servers whose slot count is unknown. */
  | { unpinned: true; role?: never; slotId?: never }
) & {
  priority: TaskPriority;
  signal?: AbortSignal;
};

export interface SlotSchedulerOptions {
  maxConcurrentActive?: number;
  /** llama-server `-np` value. Defaults to 3. */
  totalSlots?: number;
}

/** Reports the server's slot count, or `undefined` when it is not known yet. */
export type TotalSlotsProbe = () => Promise<number | undefined>;

interface ActiveTaskEntry {
  id: number;
  role?: LogicalSlotRole;
  /** Physical slot held for as long as the task is active. */
  slotId: number;
  priority: TaskPriority;
  abortController: AbortController;
  preempted: boolean;
}

interface QueuedTaskEntry {
  id: number;
  role?: LogicalSlotRole;
  /** Legacy physical slot; resolved (and clamped) only when the task is considered. */
  slotId?: number;
  priority: TaskPriority;
  signal?: AbortSignal;
  resolve: (entry: ActiveTaskEntry) => void;
  reject: (err: unknown) => void;
  abortCleanup?: () => void;
}

const PRIORITY_RANK: Record<TaskPriority, number> = {
  HIGH: 0,
  NORMAL: 1,
  LOW: 2,
};

/**
 * Maps logical roles onto llama-server's physical slots (`-np 1..4+`), runs at most one
 * task per physical slot and at most `maxConcurrentActive` tasks overall, supports task
 * priorities (HIGH / NORMAL / LOW), and preempts LOW background tasks when a HIGH
 * priority live turn needs a slot or capacity.
 */
export class SlotScheduler {
  private readonly baseMaxConcurrent: number;
  /** Temporary raises from withConcurrency(); overlapping callers each keep their own. */
  private readonly raises: Array<{ limit: number }> = [];
  private slotCount = DEFAULT_TOTAL_SLOTS;
  private slotCountKnown = false;
  private probe?: TotalSlotsProbe;
  private probing?: Promise<void>;
  private nextTaskId = 1;
  private readonly active = new Map<number, ActiveTaskEntry>();
  private readonly queue: QueuedTaskEntry[] = [];

  constructor(options: SlotSchedulerOptions = {}) {
    this.baseMaxConcurrent = options.maxConcurrentActive ?? 2;
    if (options.totalSlots !== undefined) this.setTotalSlots(options.totalSlots);
  }

  get totalSlots(): number {
    return this.slotCount;
  }

  get maxConcurrentActive(): number {
    return Math.max(this.baseMaxConcurrent, ...this.raises.map((r) => r.limit));
  }

  get effectiveMaxConcurrent(): number {
    const base = Math.min(this.baseMaxConcurrent, this.slotCount);
    // With an unknown slot count, a raise is not clamped to the default guess.
    if (!this.slotCountKnown) return Math.max(base, ...this.raises.map((r) => r.limit));
    return Math.min(this.maxConcurrentActive, this.slotCount);
  }

  /** The reported slot count, asking the probe first; `undefined` if nothing reported one. */
  async knownTotalSlots(): Promise<number | undefined> {
    await this.syncTotalSlots();
    return this.slotCountKnown ? this.slotCount : undefined;
  }

  /** Allows up to `limit` active tasks while `fn` runs. */
  async withConcurrency<T>(limit: number, fn: () => Promise<T>): Promise<T> {
    const raise = { limit };
    this.raises.push(raise);
    try {
      this.drainQueue();
      return await fn();
    } finally {
      this.raises.splice(this.raises.indexOf(raise), 1);
    }
  }

  setTotalSlots(totalSlots: number): void {
    if (!Number.isFinite(totalSlots)) return;
    this.slotCount = Math.max(1, Math.floor(totalSlots));
    this.slotCountKnown = true;
    this.drainQueue();
  }

  /**
   * Registers a slot-count source and queries it right away. Until it returns a number,
   * each `run()` asks again first, so a server that is still starting is picked up later.
   */
  setTotalSlotsProbe(probe: TotalSlotsProbe): void {
    this.probe = probe;
    void this.syncTotalSlots();
  }

  private syncTotalSlots(): Promise<void> {
    const probe = this.probe;
    if (!probe) return Promise.resolve();
    this.probing ??= probe()
      .then((totalSlots) => {
        if (totalSlots === undefined) return;
        this.probe = undefined;
        this.setTotalSlots(totalSlots);
      })
      .catch(() => {})
      .finally(() => {
        this.probing = undefined;
      });
    return this.probing;
  }

  resolveSlot(role: LogicalSlotRole): number {
    return resolvePhysicalSlot(role, this.slotCount);
  }

  /** -1 for an unpinned task. */
  private physicalSlotOf(task: { role?: LogicalSlotRole; slotId?: number }): number {
    if (task.role) return this.resolveSlot(task.role);
    return task.slotId === undefined ? -1 : Math.min(task.slotId, this.slotCount - 1);
  }

  getActiveCount(): number {
    return this.active.size;
  }

  getActiveSlots(): number[] {
    return Array.from(this.active.values()).map((t) => t.slotId);
  }

  getQueueLength(): number {
    return this.queue.length;
  }

  /**
   * Preempts LOW tasks. A role matches only tasks of that role, even when roles share a
   * physical slot; a number matches the physical slot.
   */
  preemptLow(target?: LogicalSlotRole | number): number {
    const matches = (task: { role?: LogicalSlotRole; slotId?: number }) =>
      target === undefined ||
      (typeof target === 'string' ? task.role === target : this.physicalSlotOf(task) === target);
    let count = 0;
    for (const entry of this.active.values()) {
      if (entry.priority === 'LOW' && matches(entry) && !entry.preempted) {
        entry.preempted = true;
        entry.abortController.abort(new PreemptedError('Low-priority background task preempted by a live turn'));
        count++;
      }
    }
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const queued = this.queue[i]!;
      if (queued.priority === 'LOW' && matches(queued)) {
        this.queue.splice(i, 1);
        queued.abortCleanup?.();
        queued.reject(new PreemptedError('Queued low-priority background task preempted by a live turn'));
        count++;
      }
    }
    return count;
  }

  async run<T>(
    opts: ScheduledTaskOptions,
    fn: (signal: AbortSignal, physicalSlotId: number) => Promise<T>
  ): Promise<T> {
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    if (this.probe) {
      await this.syncTotalSlots();
      if (opts.signal?.aborted) {
        throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
    }

    const taskId = this.nextTaskId++;
    const entry = await this.acquire(taskId, opts);

    const externalAbort = () => {
      entry.abortController.abort(
        opts.signal?.reason ?? new DOMException('Aborted', 'AbortError')
      );
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        this.active.delete(taskId);
        this.drainQueue();
        throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      opts.signal.addEventListener('abort', externalAbort, { once: true });
    }

    try {
      return await fn(entry.abortController.signal, entry.slotId);
    } finally {
      if (opts.signal) {
        opts.signal.removeEventListener('abort', externalAbort);
      }
      this.active.delete(taskId);
      this.drainQueue();
    }
  }

  private acquire(taskId: number, opts: ScheduledTaskOptions): Promise<ActiveTaskEntry> {
    return new Promise<ActiveTaskEntry>((resolve, reject) => {
      const queued: QueuedTaskEntry = {
        id: taskId,
        role: opts.role,
        slotId: opts.slotId,
        priority: opts.priority,
        signal: opts.signal,
        resolve,
        reject,
      };

      if (opts.signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(queued);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            reject(opts.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          }
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
        queued.abortCleanup = () => opts.signal?.removeEventListener('abort', onAbort);
      }

      this.insertSorted(queued);
      this.drainQueue();
    });
  }

  private insertSorted(entry: QueuedTaskEntry): void {
    const rank = PRIORITY_RANK[entry.priority];
    let insertIdx = this.queue.length;
    for (let i = 0; i < this.queue.length; i++) {
      if (PRIORITY_RANK[this.queue[i]!.priority] > rank) {
        insertIdx = i;
        break;
      }
    }
    this.queue.splice(insertIdx, 0, entry);
  }

  private holderOf(physicalSlotId: number): ActiveTaskEntry | undefined {
    for (const entry of this.active.values()) {
      if (entry.slotId === physicalSlotId) return entry;
    }
    return undefined;
  }

  private preempt(entry: ActiveTaskEntry): void {
    entry.preempted = true;
    entry.abortController.abort(new PreemptedError());
  }

  /** Admits, in priority order, every queued task that has both capacity and a free slot. */
  private drainQueue(): void {
    let i = 0;
    while (i < this.queue.length && this.active.size < this.effectiveMaxConcurrent) {
      const next = this.queue[i]!;
      const physicalSlotId = this.physicalSlotOf(next);
      if (!next.signal?.aborted && physicalSlotId >= 0 && this.holderOf(physicalSlotId)) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      next.abortCleanup?.();
      if (next.signal?.aborted) {
        next.reject(next.signal.reason ?? new DOMException('Aborted', 'AbortError'));
        continue;
      }
      const entry: ActiveTaskEntry = {
        id: next.id,
        role: next.role,
        slotId: physicalSlotId,
        priority: next.priority,
        abortController: new AbortController(),
        preempted: false,
      };
      this.active.set(entry.id, entry);
      next.resolve(entry);
    }
    this.preemptForWaitingHigh();
  }

  private preemptForWaitingHigh(): void {
    // Slots a waiting HIGH task could get by preempting: free ones and LOW-held ones.
    const wanted = new Set<number>();
    for (const queued of this.queue) {
      if (queued.priority !== 'HIGH') continue;
      const physicalSlotId = this.physicalSlotOf(queued);
      if (physicalSlotId < 0) continue;
      const holder = this.holderOf(physicalSlotId);
      if (holder && holder.priority !== 'LOW') continue;
      wanted.add(physicalSlotId);
      // Only the holder can free this slot.
      if (holder && !holder.preempted) this.preempt(holder);
    }

    if (this.active.size < this.effectiveMaxConcurrent) return;
    let releasing = [...this.active.values()].filter((t) => t.preempted).length;
    for (const entry of this.active.values()) {
      if (releasing >= wanted.size) break;
      if (entry.priority === 'LOW' && !entry.preempted) {
        this.preempt(entry);
        releasing++;
      }
    }
  }
}
