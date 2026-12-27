import type { StoryRef } from './client';

export function storyIdFromSearch(search: string): string | null {
  return new URLSearchParams(search).get('story') || null;
}

/** The story a `?story=<id>` link points at, if the harness lists it. */
export function resolveDeepLink(search: string, stories: StoryRef[]): StoryRef | null {
  const id = storyIdFromSearch(search);
  return id ? stories.find((story) => story.id === id) ?? null : null;
}

/** Path + query + hash for the current page with `story` set, or removed when `id` is null. */
export function withStoryParam(href: string, id: string | null): string {
  const url = new URL(href);
  if (id) url.searchParams.set('story', id);
  else url.searchParams.delete('story');
  return `${url.pathname}${url.search}${url.hash}`;
}
