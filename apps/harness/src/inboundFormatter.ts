import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { readTextNormalized } from '@story-harness/repo';
import { NarrativeProfileSchema, type NarrativeProfile } from '@story-harness/shared';

export interface InboundFormatInput {
  repoDir: string;
  strand?: string;
  world_constraints?: string | string[] | Record<string, unknown>;
  profileOverride?: Partial<NarrativeProfile>;
}

export interface FormattedInboundContext {
  profile: NarrativeProfile;
  /** Stable guidance that belongs in Slot 0's cached system prefix. */
  profileGuidance: string;
  /** Per-turn world facts that belong in Slot 0's replaceable trailing block. */
  worldConstraints: string;
  /** Combined compatibility view for callers that need the full formatted context. */
  plainEnglish: string;
}

function humanizeKey(key: string): string {
  const cleaned = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (!cleaned) return 'Detail';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function formatStructuredValue(val: unknown, indent = ''): string[] {
  if (val === null || val === undefined) return [];
  if (typeof val === 'string') {
    return val.trim().length > 0 ? [`${indent}- ${val.trim()}`] : [];
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return [`${indent}- ${String(val)}`];
  }
  if (Array.isArray(val)) {
    const lines: string[] = [];
    for (const item of val) {
      lines.push(...formatStructuredValue(item, indent));
    }
    return lines;
  }
  if (typeof val === 'object') {
    const lines: string[] = [];
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const label = humanizeKey(k);
      if (v === null || v === undefined) continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        lines.push(`${indent}- ${label}: ${String(v)}`);
      } else if (Array.isArray(v) && v.every((x) => typeof x !== 'object' || x === null)) {
        const joined = v.map((x) => String(x)).join(', ');
        lines.push(`${indent}- ${label}: ${joined}`);
      } else {
        lines.push(`${indent}- ${label}:`);
        lines.push(...formatStructuredValue(v, `${indent}  `));
      }
    }
    return lines;
  }
  return [];
}

function parseConstraintInput(
  input: string | string[] | Record<string, unknown>
): string | string[] | Record<string, unknown> {
  if (typeof input !== 'string') return input;
  const trimmed = input.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return input;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed !== null &&
      (typeof parsed === 'object' || typeof parsed === 'string' || Array.isArray(parsed))
    ) {
      return parsed as string | string[] | Record<string, unknown>;
    }
  } catch {
    // A prose string is valid input too; preserve it as written when it is not JSON.
  }
  return input;
}

function loadRepoProfile(repoDir: string, override?: Partial<NarrativeProfile>): NarrativeProfile {
  const profilePath = path.join(repoDir, 'narrative_profile.yaml');
  let base: Partial<NarrativeProfile> = {
    delivery_scope: 'scene',
    agency_lock: true,
    strict_engine_authority: false,
    preferred_cycle: 'A',
  };
  if (fs.existsSync(profilePath)) {
    const parsed = YAML.parse(readTextNormalized(profilePath));
    if (parsed && typeof parsed === 'object') {
      base = { ...base, ...(parsed as Partial<NarrativeProfile>) };
    }
  }
  return NarrativeProfileSchema.parse({ ...base, ...(override ?? {}) });
}

function loadFallbackStrandState(repoDir: string, strand: string): Record<string, unknown> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(strand)) return null;
  const statePath = path.join(repoDir, 'states', `${strand}.yaml`);
  if (!fs.existsSync(statePath)) return null;
  const parsed = YAML.parse(readTextNormalized(statePath));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return null;
}

function describeDeliveryScope(scope: string): string {
  const lower = scope.trim().toLowerCase();
  if (lower === 'scene') return 'Write a complete, self-contained scene-length passage.';
  if (lower === 'turn') return 'Write a concise single-turn response.';
  if (lower === 'beat') return 'Write a focused single dramatic beat.';
  if (lower === 'chapter') return 'Write a full chapter-length narrative unit.';
  return `Pace the passage at ${scope} length.`;
}

/**
 * Deterministically translates narrative_profile.yaml + world_constraints (or fallback states/<strand>.yaml)
 * into crisp, plain-English directives for Slot 0 with zero raw schema/variable names.
 */
export function formatInboundContext(input: InboundFormatInput): FormattedInboundContext {
  const profile = loadRepoProfile(input.repoDir, input.profileOverride);
  const strand = input.strand ?? 'main';

  const ruleLines: string[] = [
    describeDeliveryScope(profile.delivery_scope),
    profile.agency_lock
      ? "Never write spoken lines, internal choices, or actions for the reader or player protagonist."
      : 'You may portray protagonist actions and decisions directly as the story demands.',
  ];

  if (profile.style_notes && profile.style_notes.trim().length > 0) {
    ruleLines.push(`Stylistic guidance: ${profile.style_notes.trim()}`);
  }

  let constraintLines: string[] = [];
  if (input.world_constraints !== undefined) {
    constraintLines = formatStructuredValue(parseConstraintInput(input.world_constraints));
  } else {
    const fallbackState = loadFallbackStrandState(input.repoDir, strand);
    if (fallbackState) {
      constraintLines = formatStructuredValue(fallbackState);
    }
  }

  if (profile.strict_engine_authority) {
    const factReference = constraintLines.length > 0 ? ' below' : '';
    ruleLines.push(
      `Treat all stated world facts and physical outcomes${factReference} as absolute canon; never alter or contradict them.`
    );
  }

  const profileGuidance = ['Delivery and Agency Guidance:', ...ruleLines.map((l) => `- ${l}`)].join(
    '\n'
  );
  const worldConstraints = constraintLines.length > 0
    ? ['Binding World Facts and Constraints:', ...constraintLines].join('\n')
    : '';

  const sections: string[] = [profileGuidance];
  if (worldConstraints.length > 0) {
    sections.push('', worldConstraints);
  }

  return {
    profile,
    profileGuidance,
    worldConstraints,
    plainEnglish: sections.join('\n'),
  };
}
