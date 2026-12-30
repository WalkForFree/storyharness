import path from 'node:path';
import { readTextNormalized } from '@story-harness/repo';

export type PromptName =
  | 'slot0_director'
  | 'slot1_author'
  | 'slot1_audit'
  | 'slot1_macro_evolve'
  | 'slot0_taste_polish'
  | 'slot1_turn_gate'
  | 'slot2_turn_gate'
  | 'slot2_assistant'
  | 'genesis'
  | 'layout_examples'
  | 'freehand_runtime'
  | 'slot1_author_intent'
  | 'genesis_bible_policy'
  | 'genesis_brief'
  | 'genesis_route'
  | 'genesis_distill'
  | 'genesis_sort'
  | 'genesis_slugs'
  | 'genesis_dedupe'
  | 'genesis_project'
  | 'genesis_entities'
  | 'genesis_threads'
  | 'genesis_desks'
  | 'genesis_select'
  | 'freehand_genesis'
  | 'freehand_turn'
  | 'slot1_act_consolidate';

const DEFAULT_PROMPTS_DIR = path.resolve(import.meta.dir, '../prompts');

/**
 * Loads an editable Markdown prompt template from apps/harness/prompts/<name>.md,
 * normalizing line endings to LF.
 */
export function loadPrompt(name: PromptName, promptsDir = DEFAULT_PROMPTS_DIR): string {
  const filePath = path.join(promptsDir, `${name}.md`);
  return readTextNormalized(filePath).replace(/^\uFEFF/, '').trim();
}
