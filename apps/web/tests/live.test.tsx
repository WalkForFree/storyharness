import { afterEach, describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { resolveDeepLink, withStoryParam } from '../src/api/deepLink';
import { EMPTY_DRAFT, pickUnit, reduceLive, subscribeStoryEvents, type AnnouncedUnit, type EventSourceLike, type LiveDraft } from '../src/api/liveStream';
import { useWorkspace } from '../src/store';
import { LiveDraftSection } from '../src/ui/StoryReader';

class FakeSource implements EventSourceLike {
  readyState = 1;
  closed = false;
  private listeners = new Map<string, (event: Event) => void>();
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: Event) => void) { this.listeners.set(type, listener); }
  close() { this.closed = true; }
  emit(type: string, data: unknown) { this.listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(data) })); }
  drop(readyState: number) { this.readyState = readyState; this.listeners.get('error')?.(new Event('error')); }
}

function subscribe() {
  const sources: FakeSource[] = [];
  const drafts: LiveDraft[] = [];
  const refreshes: Array<AnnouncedUnit | undefined> = [];
  const stop = subscribeStoryEvents('harbor', { onDraft: (d) => drafts.push(d), onRefresh: (a) => refreshes.push(a) }, (url) => {
    const source = new FakeSource(url);
    sources.push(source);
    return source;
  }, 1);
  return { sources, drafts, refreshes, stop, emit: (type: string, data: unknown) => sources.at(-1)!.emit(type, data) };
}

describe('?story= deep link', () => {
  const stories = [{ id: 'harbor' }, { id: 'the_light_a1b2' }];

  it('resolves only a listed story', () => {
    expect(resolveDeepLink('?story=the_light_a1b2', stories)).toEqual({ id: 'the_light_a1b2' });
    expect(resolveDeepLink('?story=gone', stories)).toBeNull();
    expect(resolveDeepLink('?story=', stories)).toBeNull();
    expect(resolveDeepLink('', stories)).toBeNull();
  });

  it('sets and removes the parameter without touching the rest of the URL', () => {
    expect(withStoryParam('http://x/app?a=1#h', 'harbor')).toBe('/app?a=1&story=harbor#h');
    expect(withStoryParam('http://x/?story=harbor', null)).toBe('/');
  });
});

describe('passive story events', () => {
  afterEach(() => useWorkspace.getState().closeStory());

  it('accumulates tokens, then clears and refreshes on unit_ready and state_changed', () => {
    const live = subscribe();
    expect(live.sources[0]!.url).toBe('/api/stories/harbor/events');
    live.emit('connected', { storyId: 'harbor', activeRun: false });
    live.emit('status', { status: 'running', message: 'Preparing the next scene…' });
    live.emit('token', { token: 'Rain ' });
    live.emit('token', { token: 'fell.' });
    expect(live.drafts.at(-1)).toMatchObject({ text: 'Rain fell.', status: 'Drafting scene…' });
    live.emit('unit_ready', { unit_id: 'unit_01', text: 'Rain fell.' });
    expect(live.drafts.at(-1)).toMatchObject({ text: '', status: 'Checking continuity…' });
    expect(live.refreshes.at(-1)).toEqual({ unitId: 'unit_01', text: 'Rain fell.' });
    live.emit('signals', {});
    expect(live.drafts.at(-1)!.status).toBe('Committing…');
    live.emit('state_changed', { reason: 'unit_committed' });
    expect(live.drafts.at(-1)).toEqual(EMPTY_DRAFT);
    expect(live.refreshes).toHaveLength(3);
    live.stop();
  });

  it('keeps the draft when an inspector edit lands mid-scene', () => {
    const live = subscribe();
    live.emit('token', { token: 'Half a sentence' });
    live.emit('state_changed', { reason: 'profile' });
    expect(live.drafts.at(-1)!.text).toBe('Half a sentence');
    expect(live.refreshes).toHaveLength(1);
    live.stop();
  });

  it('labels Genesis phases and drops the intent stream when the phase moves on', () => {
    let draft = reduceLive(EMPTY_DRAFT, 'phase', { phase: 'ingesting_canon' });
    draft = reduceLive(draft, 'progress', { type: 'step_start' });
    expect(draft.status).toBe('Reading the story bible…');
    draft = reduceLive(draft, 'phase', { phase: 'synthesizing_intent' });
    draft = reduceLive(draft, 'token', { token: '# Author Intent' });
    expect(draft).toMatchObject({ kind: 'intent', text: '# Author Intent' });
    draft = reduceLive(draft, 'phase', { phase: 'committing_genesis' });
    expect(draft).toMatchObject({ kind: 'scene', text: '', status: 'Committing…' });
    expect(reduceLive(draft, 'ready', {})).toEqual(EMPTY_DRAFT);
  });

  it('shows a failure and starts clean on the next run', () => {
    let draft = reduceLive(EMPTY_DRAFT, 'token', { token: 'old' });
    draft = reduceLive(draft, 'error', { message: 'model offline' });
    expect(draft).toMatchObject({ text: 'old', failed: true, status: 'Generation failed: model offline' });
    expect(reduceLive(draft, 'token', { token: 'new' })).toMatchObject({ text: 'new', failed: false });
  });

  it('marks a mid-run join and refreshes again after a reconnect', () => {
    const live = subscribe();
    live.emit('connected', { activeRun: true });
    expect(live.drafts.at(-1)!.partial).toBe(true);
    live.emit('connected', { activeRun: false });
    expect(live.drafts.at(-1)).toEqual(EMPTY_DRAFT);
    expect(live.refreshes).toHaveLength(2);
    live.stop();
  });

  it('tells connection errors from harness errors, reopens a closed stream and cleans up', async () => {
    const live = subscribe();
    live.sources[0]!.drop(0);
    expect(live.drafts).toHaveLength(0);
    live.sources[0]!.drop(2);
    await Bun.sleep(10);
    expect(live.sources).toHaveLength(2);
    live.stop();
    expect(live.sources[1]!.closed).toBe(true);
    live.sources[1]!.emit('token', { token: 'late' });
    expect(live.drafts).toHaveLength(0);
  });

  it('follows the newest unit without yanking a reader who is looking back', () => {
    const before = { units: [{ unitId: 'unit_00' }, { unitId: 'unit_01' }] };
    const after = { units: [...before.units, { unitId: 'unit_02' }] };
    expect(pickUnit(before, 'unit_01', after, 'unit_02')).toBe('unit_02');
    expect(pickUnit(before, 'unit_00', after, 'unit_02')).toBe('unit_00');
    // A pivot can remove the unit being read.
    expect(pickUnit(after, 'unit_01', { units: [{ unitId: 'unit_00' }] })).toBe('unit_00');
  });

  it('resets the draft on story switch and renders it in the reader', () => {
    useWorkspace.getState().setLiveDraft({ ...EMPTY_DRAFT, text: 'Fog rolled in.', status: 'Drafting scene…' });
    const html = renderToStaticMarkup(<LiveDraftSection draft={useWorkspace.getState().liveDraft} />);
    expect(html).toContain('Fog rolled in.');
    expect(html).toContain('Drafting scene…');
    useWorkspace.getState().openStory('other', {});
    expect(useWorkspace.getState().liveDraft).toEqual(EMPTY_DRAFT);
  });
});
