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
  | 'freehand_runtime';

const DEFAULT_PROMPTS_DIR = path.resolve(import.meta.dir, '../prompts');

/**
 * Loads an editable Markdown prompt template from apps/harness/prompts/<name>.md,
 * normalizing line endings to LF.
 */
export function loadPrompt(name: PromptName, promptsDir = DEFAULT_PROMPTS_DIR): string {
  const filePath = path.join(promptsDir, `${name}.md`);
  return readTextNormalized(filePath).trim();
}
