import { describe, expect, test } from 'bun:test';
import { PreemptedError, resolvePhysicalSlot, SlotScheduler, type LogicalSlotRole } from '../src/index.ts';

const ROLES: LogicalSlotRole[] = ['writer', 'showrunner', 'assistant', 'chat'];
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** A task that records its physical slot and runs until released or aborted. */
function hold(scheduler: SlotScheduler, opts: Parameters<SlotScheduler['run']>[0]) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const task = { slot: undefined as number | undefined, release, done: Promise.resolve() as Promise<unknown> };
  task.done = scheduler.run(opts, (signal, physicalSlotId) => {
    task.slot = physicalSlotId;
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      void gate.then(resolve);
    });
  }).catch((error) => error);
  return task;
}

describe('SlotScheduler logical-to-physical routing', () => {
  test('maps every role for -np 1, 2, 3 and 4+', () => {
    const map = (n: number) => ROLES.map((role) => resolvePhysicalSlot(role, n));
    expect(map(1)).toEqual([0, 0, 0, 0]);
    expect(map(2)).toEqual([0, 1, 0, 1]);
    expect(map(3)).toEqual([0, 1, 2, 2]);
    expect(map(4)).toEqual([0, 1, 2, 3]);
    expect(map(8)).toEqual([0, 1, 2, 3]);
    expect(new SlotScheduler().totalSlots).toBe(3);
  });

  test('runs one task per physical slot without head-of-line blocking', async () => {
    const scheduler = new SlotScheduler({ totalSlots: 3 });
    const assistant = hold(scheduler, { role: 'assistant', priority: 'NORMAL' });
    const chat = hold(scheduler, { role: 'chat', priority: 'NORMAL' });
    const writer = hold(scheduler, { role: 'writer', priority: 'NORMAL' });
    await tick();
    expect([assistant.slot, chat.slot, writer.slot]).toEqual([2, undefined, 0]);
    expect(scheduler.getQueueLength()).toBe(1);
    writer.release();
    await writer.done;
    expect(chat.slot).toBeUndefined();
    assistant.release();
    await tick();
    expect(chat.slot).toBe(2);
    chat.release();
    await chat.done;
  });

  test('totalSlots = 1 serialises everything on slot 0, including legacy slotIds', async () => {
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2, totalSlots: 1 });
    expect(scheduler.effectiveMaxConcurrent).toBe(1);
    const first = hold(scheduler, { slotId: 2, priority: 'NORMAL' });
    const second = hold(scheduler, { role: 'showrunner', priority: 'NORMAL' });
    await tick();
    expect([first.slot, second.slot]).toEqual([0, undefined]);
    first.release();
    await tick();
    expect(second.slot).toBe(0);
    second.release();
    await second.done;
  });

  for (const totalSlots of [3, 4]) {
    test(`no other role lands on the showrunner slot with ${totalSlots} slots`, async () => {
      const scheduler = new SlotScheduler({ maxConcurrentActive: 4, totalSlots });
      const showrunner = hold(scheduler, { role: 'showrunner', priority: 'LOW' });
      const others = (['writer', 'assistant', 'chat'] as const).map((role) => hold(scheduler, { role, priority: 'HIGH' }));
      await tick();
      expect(scheduler.getActiveSlots().filter((slot) => slot === 1)).toHaveLength(1);
      expect(others.map((task) => task.slot)).not.toContain(1);
      showrunner.release();
      others.forEach((task) => task.release());
      await Promise.all([showrunner, ...others].map((task) => task.done));
    });
  }

  test('a HIGH task preempts the LOW holder of its slot, not an unrelated LOW task', async () => {
    const scheduler = new SlotScheduler({ maxConcurrentActive: 3, totalSlots: 3 });
    const showrunner = hold(scheduler, { role: 'showrunner', priority: 'LOW' });
    const assistant = hold(scheduler, { role: 'assistant', priority: 'LOW' });
    const chat = hold(scheduler, { role: 'chat', priority: 'HIGH' });
    await tick();
    expect(await assistant.done).toBeInstanceOf(PreemptedError);
    expect(chat.slot).toBe(2);
    expect(scheduler.getActiveSlots().sort()).toEqual([1, 2]);
    showrunner.release();
    chat.release();
    await Promise.all([showrunner.done, chat.done]);
  });

  test('preemptLow by role works when roles share a slot', async () => {
    const scheduler = new SlotScheduler({ totalSlots: 1 });
    const background = hold(scheduler, { role: 'showrunner', priority: 'LOW' });
    await tick();
    expect(scheduler.preemptLow('writer')).toBe(0);
    expect(scheduler.preemptLow('showrunner')).toBe(1);
    expect(await background.done).toBeInstanceOf(PreemptedError);
  });

  test('waits for the slot-count probe and retries it until the server answers', async () => {
    const scheduler = new SlotScheduler();
    let answer: number | undefined;
    scheduler.setTotalSlotsProbe(async () => answer);
    expect(await scheduler.run({ role: 'assistant', priority: 'HIGH' }, async (_s, slot) => slot)).toBe(2);
    answer = 1;
    expect(await scheduler.run({ role: 'assistant', priority: 'HIGH' }, async (_s, slot) => slot)).toBe(0);
    expect(scheduler.totalSlots).toBe(1);
  });
});
