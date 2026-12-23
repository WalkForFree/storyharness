import { afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listModelProfiles, readModelProfile, saveModelProfile } from '../../harness/src/profile';

const roots: string[] = [];
function profilesDir() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-profiles-')); roots.push(dir); return dir; }
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

it('lists valid and invalid profiles without failing the entire listing', () => {
  const dir = profilesDir();
  fs.writeFileSync(path.join(dir, 'good.yaml'), 'execution_mode: freehand_single\ntools: [bash]\nsamplers: {}\n');
  fs.writeFileSync(path.join(dir, 'bad.yaml'), 'execution_mode: [\n');
  const entries = listModelProfiles(dir);
  expect(entries.map((entry) => entry.file)).toEqual(['bad.yaml', 'good.yaml']);
  expect(entries[0].error).toBeString();
  expect(entries[1]).toMatchObject({ execution_mode: 'freehand_single', tools: ['bash'], profile: { samplers: {} } });
});

it('reads, validates, and atomically saves profiles while preserving empty samplers', () => {
  const dir = profilesDir();
  const saved = saveModelProfile(dir, 'custom.yaml', { profile: { name: 'custom', execution_mode: 'freehand_single', tools: ['bash'], samplers: {} } });
  expect(saved.profile.samplers).toEqual({});
  expect(saved.rawYaml).toContain('samplers: {}');
  expect(readModelProfile(dir, 'custom.yaml')).toMatchObject({ profile: { name: 'custom', samplers: {} } });
  expect(() => saveModelProfile(dir, 'custom.yaml', { profile: { tools: [] } })).toThrow();
  expect(() => saveModelProfile(dir, 'custom.yaml', { rawYaml: 'tools: [' })).toThrow();
  expect(() => readModelProfile(dir, '../custom.yaml')).toThrow('Invalid model profile filename');
});
