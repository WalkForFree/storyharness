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

export interface ModelProfileEntry {
  file: string;
  name?: string;
  execution_mode?: ModelProfile['execution_mode'];
  tools?: ModelProfile['tools'];
  profile?: ModelProfile;
  rawYaml: string;
  error?: string;
}

export class ModelProfileFileError extends Error {
  constructor(message: string) { super(message); this.name = 'ModelProfileFileError'; }
}

function resolveProfileFile(profilesDir: string, file: string): string {
  if (!/^[a-zA-Z0-9._-]+\.ya?ml$/.test(file) || file === '.' || file === '..') {
    throw new ModelProfileFileError(`Invalid model profile filename: ${file}`);
  }
  const root = path.resolve(profilesDir);
  const resolved = path.resolve(root, file);
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new ModelProfileFileError('Model profile path must stay inside the profiles directory.');
  if (fs.existsSync(root) && fs.existsSync(resolved)) {
    const realRelative = path.relative(fs.realpathSync(root), fs.realpathSync(resolved));
    if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) throw new ModelProfileFileError('Model profile path must stay inside the profiles directory.');
  }
  return resolved;
}

export function listModelProfiles(profilesDir: string): ModelProfileEntry[] {
  if (!fs.existsSync(profilesDir)) return [];
  return fs.readdirSync(profilesDir).filter((file) => /\.ya?ml$/i.test(file)).sort((a, b) => a.localeCompare(b)).map((file) => {
    let rawYaml = '';
    try {
      rawYaml = fs.readFileSync(resolveProfileFile(profilesDir, file), 'utf8').replace(/\r\n/g, '\n');
      const profile = ModelProfileSchema.parse(YAML.parse(rawYaml) ?? {});
      return { file, name: profile.name, execution_mode: profile.execution_mode, tools: profile.tools, profile, rawYaml };
    } catch (error) { return { file, rawYaml, error: error instanceof Error ? error.message : String(error) }; }
  });
}

export function readModelProfile(profilesDir: string, file: string): { file: string; profile: ModelProfile; rawYaml: string } {
  const target = resolveProfileFile(profilesDir, file);
  if (!fs.existsSync(target)) throw Object.assign(new ModelProfileFileError(`Model profile not found: ${file}`), { status: 404 });
  const rawYaml = fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
  return { file, profile: ModelProfileSchema.parse(YAML.parse(rawYaml) ?? {}), rawYaml };
}

export function saveModelProfile(profilesDir: string, file: string, input: { profile?: unknown; rawYaml?: string }): { file: string; profile: ModelProfile; rawYaml: string } {
  const target = resolveProfileFile(profilesDir, file);
  fs.mkdirSync(path.resolve(profilesDir), { recursive: true });
  let profile: ModelProfile;
  let rawYaml: string;
  if (input.rawYaml !== undefined) {
    profile = ModelProfileSchema.parse(YAML.parse(input.rawYaml) ?? {});
    rawYaml = input.rawYaml.replace(/\r\n/g, '\n').replace(/\n*$/, '\n');
  } else if (input.profile !== undefined) {
    profile = ModelProfileSchema.parse(input.profile);
    rawYaml = YAML.stringify(profile).replace(/\r\n/g, '\n').replace(/\n*$/, '\n');
  } else throw new ModelProfileFileError('Provide profile or rawYaml.');
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  try { fs.writeFileSync(temp, rawYaml, 'utf8'); fs.renameSync(temp, target); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  return { file, profile, rawYaml };
}
