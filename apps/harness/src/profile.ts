import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { ModelProfileSchema, type ModelProfile } from '@story-harness/shared';

const DEFAULT_PROFILE_PATH = path.resolve(import.meta.dir, '../../../profiles/gemma4_26b.yaml');

/**
 * Resolves and validates a ModelProfile YAML file from disk.
 * Defaults to `process.env.MODEL_PROFILE` or `profiles/gemma4_26b.yaml`.
 */
export function loadModelProfile(profilePath?: string): ModelProfile {
  const requested = profilePath ?? process.env.MODEL_PROFILE;
  const resolved = requested
    ? path.isAbsolute(requested)
      ? requested
      : path.resolve(process.cwd(), requested)
    : DEFAULT_PROFILE_PATH;

  if (!fs.existsSync(resolved)) {
    throw new Error(`Model profile not found at "${resolved}".`);
  }
  const raw = fs.readFileSync(resolved, 'utf8').replace(/\r\n/g, '\n');
  const parsed = YAML.parse(raw) ?? {};
  return ModelProfileSchema.parse(parsed);
}
