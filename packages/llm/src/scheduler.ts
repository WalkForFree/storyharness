import type { SlotId } from './client.ts';

export type TaskPriority = 'HIGH' | 'NORMAL' | 'LOW';

export class PreemptedError extends Error {
  constructor(message = 'Task preempted by higher-priority slot request') {
    super(message);
    this.name = 'PreemptedError';
  }
}

export interface ScheduledTaskOptions {
  slotId: SlotId | number;
  priority: TaskPriority;
  signal?: AbortSignal;
}

export interface SlotSchedulerOptions {
  maxConcurrentActive?: number;
}

interface ActiveTaskEntry {
  id: number;
  slotId: number;
  priority: TaskPriority;
  abortController: AbortController;
  preempted: boolean;
}

interface QueuedTaskEntry {
  id: number;
  slotId: number;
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
 * Enforces the <= 2 active slots concurrency invariant across llama-server slots {0, 1, 2},
 * supports task priorities (HIGH / NORMAL / LOW), and preempts LOW background tasks
 * when a HIGH priority live turn needs capacity.
 */
export class SlotScheduler {
  readonly maxConcurrentActive: number;
  private nextTaskId = 1;
  private readonly active = new Map<number, ActiveTaskEntry>();
  private readonly queue: QueuedTaskEntry[] = [];

  constructor(options: SlotSchedulerOptions = {}) {
    this.maxConcurrentActive = options.maxConcurrentActive ?? 2;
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

  preemptLow(slotId?: number): number {
    let count = 0;
    for (const entry of this.active.values()) {
      if (entry.priority === 'LOW' && (slotId === undefined || entry.slotId === slotId) && !entry.preempted) {
        entry.preempted = true;
        entry.abortController.abort(new PreemptedError('Low-priority background task preempted by a live turn'));
        count++;
      }
    }
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const queued = this.queue[i]!;
      if (queued.priority === 'LOW' && (slotId === undefined || queued.slotId === slotId)) {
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
    fn: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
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
      return await fn(entry.abortController.signal);
    } finally {
      if (opts.signal) {
        opts.signal.removeEventListener('abort', externalAbort);
      }
      this.active.delete(taskId);
      this.drainQueue();
    }
  }

  private createActiveEntry(
    id: number,
    slotId: number,
    priority: TaskPriority
  ): ActiveTaskEntry {
    const entry: ActiveTaskEntry = {
      id,
      slotId,
      priority,
      abortController: new AbortController(),
      preempted: false,
    };
    this.active.set(id, entry);
    return entry;
  }

  private acquire(taskId: number, opts: ScheduledTaskOptions): Promise<ActiveTaskEntry> {
    if (this.active.size < this.maxConcurrentActive && this.queue.length === 0) {
      return Promise.resolve(this.createActiveEntry(taskId, opts.slotId, opts.priority));
    }

    if (opts.priority === 'HIGH' && this.active.size >= this.maxConcurrentActive) {
      this.preemptOneLowTask(opts.slotId);
    }

    return new Promise<ActiveTaskEntry>((resolve, reject) => {
      const queued: QueuedTaskEntry = {
        id: taskId,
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

  private preemptOneLowTask(preferredSlotId: number): boolean {
    let candidate: ActiveTaskEntry | undefined;
    for (const entry of this.active.values()) {
      if (entry.priority === 'LOW' && !entry.preempted) {
        if (entry.slotId === preferredSlotId) {
          candidate = entry;
          break;
        }
        candidate ??= entry;
      }
    }
    if (!candidate) return false;
    candidate.preempted = true;
    candidate.abortController.abort(new PreemptedError());
    return true;
  }

  private drainQueue(): void {
    while (this.active.size < this.maxConcurrentActive && this.queue.length > 0) {
      const next = this.queue.shift()!;
      next.abortCleanup?.();
      if (next.signal?.aborted) {
        next.reject(next.signal.reason ?? new DOMException('Aborted', 'AbortError'));
        continue;
      }
      const entry = this.createActiveEntry(next.id, next.slotId, next.priority);
      next.resolve(entry);
    }

    if (
      this.active.size >= this.maxConcurrentActive &&
      this.queue.length > 0 &&
      this.queue[0]!.priority === 'HIGH'
    ) {
      this.preemptOneLowTask(this.queue[0]!.slotId);
    }
  }
}
