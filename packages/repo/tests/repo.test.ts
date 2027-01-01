import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  commitUnit,
  countTokens,
  expandDesk,
  initStoryRepo,
  lintRepo,
  promoteStaged,
  readTextNormalized,
  rebuildEntityIndex,
  rebuildTimeline,
  rollbackToUnit,
  runGit,
  writeTextNormalized,
} from '../src/index.ts';

const tempDirs: string[] = [];

beforeAll(() => {
  countTokens('warmup');
});

function createTempStoryRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-test-'));
  tempDirs.push(dir);
  initStoryRepo(dir);
  fs.appendFileSync(
    path.join(dir, '.git', 'config'),
    '\n[user]\n\tname = Test Author\n\temail = test@example.com\n',
    'utf8'
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Story Archive Core (packages/repo)', () => {
  test('linter warns loudly for wrong entity headings and unit-only meaning frontmatter', () => {
    const dir = createTempStoryRepo();
    writeTextNormalized(
      path.join(dir, 'entities', 'bad_contract.md'),
      `---
kind: person
meaning: This belongs on a unit.
---
# Invariants
- Incorrect heading.
# Epoch: main
### Stage
- No parser Epoch.
`
    );

    const lint = lintRepo(dir);
    expect(lint.warnings.some((warning) => warning.code === 'INVALID_ENTITY_HEADING')).toBe(true);
    expect(lint.warnings.some((warning) => warning.code === 'ENTITY_UNKNOWN_FRONTMATTER')).toBe(true);
    expect(lint.warnings.find((warning) => warning.code === 'INVALID_ENTITY_HEADING')?.message).toContain('requires H2');
    expect(lint.warnings.find((warning) => warning.code === 'ENTITY_UNKNOWN_FRONTMATTER')?.message).toContain('units/*.md');
  });

  test('1. Repo init + commitUnit failure/success gating', () => {
    const dir = createTempStoryRepo();

    for (const expectedDir of ['entities', 'units', 'staged', 'states', 'archives', '.git']) {
      expect(fs.existsSync(path.join(dir, expectedDir))).toBe(true);
    }
    for (const expectedFile of [
      'debts.yaml',
      'reader_taste.md',
      'author_intent.md',
      'desk_showrunner.md',
      'desk_stage.md',
      'narrative_profile.yaml',
      'entities/INDEX.md',
      'units/TIMELINE.md',
    ]) {
      expect(fs.existsSync(path.join(dir, expectedFile))).toBe(true);
    }

    // Broken wikilink inside unit_01 should gate commitUnit cleanly without committing or tagging
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
time_label: Rainy night
meaning: Marcus meets a stranger at the pier.
---
[[marcus]] waited under the sodium lamp.
`
    );

    const failedCommit = commitUnit(dir, 'unit_01');
    expect(failedCommit.ok).toBe(false);
    if (!failedCommit.ok) {
      expect(failedCommit.errors.some((e) => e.code === 'BROKEN_WIKILINK')).toBe(true);
    }
    // Verify no git commit or tag was created
    expect(runGit(dir, ['rev-parse', '--verify', 'HEAD']).exitCode).not.toBe(0);
    expect(runGit(dir, ['tag', '--list']).stdout.trim()).toBe('');

    // Add marcus entity and commit again
    writeTextNormalized(
      path.join(dir, 'entities', 'marcus.md'),
      `---
kind: person
status: active
---
## Invariants
- Tall, scarred knuckles.

## Epoch: main
### Showrunner
- Investigating harbor arson.
### Stage
- Raspy voice; smells of wet wool.
`
    );

    const okCommit = commitUnit(dir, 'unit_01');
    expect(okCommit.ok).toBe(true);
    if (okCommit.ok) {
      expect(okCommit.tag).toBe('unit_01');
      expect(okCommit.commitHash.length).toBeGreaterThan(6);
    }
    expect(runGit(dir, ['tag', '--list']).stdout.trim()).toBe('unit_01');
    expect(readTextNormalized(path.join(dir, 'entities', 'INDEX.md'))).toContain('marcus (person | active)');
    expect(readTextNormalized(path.join(dir, 'units', 'TIMELINE.md'))).toContain('[unit_01] ("Rainy night") [marcus]');
  });

  test('2. Pointer expansion (#Invariants, #main/Stage, debts.yaml#id, units/unit_01.md:10-20) + over-budget breakdown', () => {
    const dir = createTempStoryRepo();

    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---\r\nkind: person\r\nstatus: active\r\naliases: [El]\r\n---\r\n## Invariants\r\n- Hazel eyes; left-handed.\r\n\r\n## Epoch: main\r\n### Showrunner\r\n- Hiding the forged seal.\r\n### Stage\r\n- Soaked grey trench coat; clipped speech.\r\n`
    );

    writeTextNormalized(
      path.join(dir, 'debts.yaml'),
      `debts:
  - debt_id: div_014
    type: UNEXPLAINED_DEBT
    summary: Wired cash to brother Leo despite claiming only child.
    entities: [elena]
    status: OPEN
    created_unit: 2
`
    );

    const unitLines: string[] = [
      '---',
      'strand: main',
      'meaning: Opening alley confrontation.',
      '---',
    ];
    for (let i = 5; i <= 25; i++) {
      unitLines.push(`Line ${i}: Rain hammered the corrugated awning over Pier 09.`);
    }
    writeTextNormalized(path.join(dir, 'units', 'unit_01.md'), unitLines.join('\r\n') + '\r\n');

    writeTextNormalized(
      path.join(dir, 'desk_stage.md'),
      `# Desk: Stage
- [[entities/elena.md#Invariants]]
- [[entities/elena.md#main/Stage]] | sticky: Watch her left hand
- [[debts.yaml#div_014]]
- [[units/unit_01.md:10-12]] | sticky: Alley atmosphere
`
    );

    const expanded = expandDesk(dir, 'desk_stage.md');
    expect(expanded.ok).toBe(true);
    expect(expanded.overBudget).toBe(false);
    expect(expanded.expandedText).not.toContain('\r');
    expect(expanded.expandedText).toContain('Hazel eyes; left-handed.');
    expect(expanded.expandedText).toContain('Soaked grey trench coat; clipped speech.');
    expect(expanded.expandedText).toContain('sticky: Watch her left hand');
    expect(expanded.expandedText).toContain('debt_id: div_014');
    expect(expanded.expandedText).toContain('Line 10: Rain hammered');
    expect(expanded.expandedText).toContain('Line 12: Rain hammered');
    expect(expanded.expandedText).not.toContain('Line 13:');
    expect(expanded.items).toHaveLength(4);
    expect(expanded.totalTokens).toBe(countTokens(expanded.expandedText));

    // Over-budget test (> 800 tokens in desk_stage.md)
    const bloatedStage = Array.from({ length: 160 }, (_, idx) =>
      `- Bullet ${idx}: Elena adjusts the brass chronometer and checks the tide chart along the flooded pier.`
    ).join('\n');
    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Hazel eyes.

## Epoch: main
### Showrunner
- Secret ledger.
### Stage
${bloatedStage}
`
    );

    const overRes = expandDesk(dir, 'desk_stage.md');
    expect(overRes.ok).toBe(false);
    expect(overRes.overBudget).toBe(true);
    expect(overRes.totalTokens).toBeGreaterThan(800);
    expect(overRes.diagnostic).toBeDefined();
    expect(overRes.diagnostic!).toContain('desk_stage.md exceeds token budget');
    expect(overRes.diagnostic!).toContain('[[entities/elena.md#main/Stage]]');
    expect(overRes.diagnostic!).toContain('tok');

    const lint = lintRepo(dir);
    expect(lint.ok).toBe(true);
    expect(lint.warnings.some((w) => w.code === 'DESK_BUDGET_EXCEEDED')).toBe(true);
  });

  test('3. Flat path rejection + duplicate alias collision (captain_vane vs vane, distinct_from escape hatch)', () => {
    const dir = createTempStoryRepo();

    // Commit vane.md first so it is in INDEX.md
    writeTextNormalized(
      path.join(dir, 'entities', 'vane.md'),
      `---
kind: person
aliases: [Harbor Inspector]
---
## Invariants
- Crooked spectacles.
`
    );
    expect(commitUnit(dir, 'unit_00').ok).toBe(true);

    // Subdirectory inside entities/ rejected
    fs.mkdirSync(path.join(dir, 'entities', 'factions'), { recursive: true });
    writeTextNormalized(
      path.join(dir, 'entities', 'factions', 'syndicate.md'),
      `---\nkind: faction\n---\n`
    );
    let lint = lintRepo(dir);
    expect(lint.ok).toBe(true);
    expect(lint.warnings.some((w) => w.code === 'FLAT_NAMESPACE')).toBe(true);
    fs.rmSync(path.join(dir, 'entities', 'factions'), { recursive: true, force: true });

    // Non-snake_case filename rejected
    writeTextNormalized(
      path.join(dir, 'entities', 'Bad-Name.md'),
      `---\nkind: person\n---\n`
    );
    lint = lintRepo(dir);
    expect(lint.ok).toBe(false);
    expect(lint.errors.some((e) => e.code === 'INVALID_ENTITY_FILENAME')).toBe(true);
    fs.rmSync(path.join(dir, 'entities', 'Bad-Name.md'));

    // New captain_vane.md collides with vane.md in INDEX.md
    writeTextNormalized(
      path.join(dir, 'entities', 'captain_vane.md'),
      `---
kind: person
---
## Invariants
- Brass compass.
`
    );
    lint = lintRepo(dir);
    expect(lint.ok).toBe(true);
    expect(lint.warnings.some((w) => w.code === 'ENTITY_COLLISION')).toBe(true);

    // Adding distinct_from: [vane] resolves the collision
    writeTextNormalized(
      path.join(dir, 'entities', 'captain_vane.md'),
      `---
kind: person
distinct_from: [vane]
---
## Invariants
- Brass compass.
`
    );
    lint = lintRepo(dir);
    expect(lint.ok).toBe(true);
  });

  test('4. merged_into redirect resolution in links, pointer expansion, and timeline extraction', () => {
    const dir = createTempStoryRepo();

    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
aliases: [El]
---
## Invariants
- Hazel eyes.

## Epoch: main
### Showrunner
- Unmasked courier.
### Stage
- Clipped voice, grey coat.
`
    );

    // Redirect stub using unquoted [[elena]] YAML syntax as well
    writeTextNormalized(
      path.join(dir, 'entities', 'hooded_courier.md'),
      `---
merged_into: [[elena]]
aliases: [the courier]
---
`
    );

    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
meaning: The courier drops off the parcel.
---
Earlier, [[hooded_courier]] slipped past the gate. The courier vanished in fog.
`
    );

    writeTextNormalized(
      path.join(dir, 'desk_stage.md'),
      `# Desk: Stage
- [[entities/hooded_courier.md#main/Stage]]
`
    );

    const lint = lintRepo(dir);
    expect(lint.ok).toBe(true);

    const expanded = expandDesk(dir, 'desk_stage.md');
    expect(expanded.ok).toBe(true);
    expect(expanded.expandedText).toContain('Clipped voice, grey coat.');
    expect(expanded.items[0]!.resolvedPointer).toBe('[[entities/elena.md#main/Stage]]');

    const tl = rebuildTimeline(dir);
    expect(tl.content).toContain('[unit_01] [elena]');
    expect(tl.content).not.toContain('[hooded_courier]');

    const idx = rebuildEntityIndex(dir);
    expect(idx.content).toContain('- hooded_courier (redirect) | merged_into: [[elena]]');
  });

  test('5. TIMELINE.md topological sorting (flashbacks, parallel_with, unanchored, missing time_label) + retroactive back-linking', () => {
    const dir = createTempStoryRepo();

    writeTextNormalized(
      path.join(dir, 'entities', 'marcus.md'),
      `---\nkind: person\n---\n## Invariants\n- Scarred.\n`
    );

    // unit_01 mentions "silver compass" BEFORE silver_compass.md exists
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
time_label: Rainy night
meaning: Marcus inspects the silver compass.
---
Marcus turned the silver compass in his palm.
`
    );

    // unit_02 is explicitly after unit_03
    writeTextNormalized(
      path.join(dir, 'units', 'unit_02.md'),
      `---
strand: main
relation: after unit_03
meaning: Marcus locks the boathouse.
---
Marcus bolted the door behind him.
`
    );

    // unit_03 is before unit_02 and parallel_with unit_01, with NO time_label
    writeTextNormalized(
      path.join(dir, 'units', 'unit_03.md'),
      `---
strand: main
relation: parallel_with unit_01
meaning: Sirens echo across the harbor.
---
Distant sirens wailed over the water.
`
    );

    // Flashback strand
    writeTextNormalized(
      path.join(dir, 'units', 'unit_04.md'),
      `---
strand: past_academy
relation: before unit_01
time_label: Ten years earlier
meaning: Marcus receives the compass at graduation.
---
Marcus accepted the silver compass from the dean.
`
    );

    // Unanchored dream
    writeTextNormalized(
      path.join(dir, 'units', 'unit_05.md'),
      `---
strand: main
relation: unanchored
time_label: Dream
meaning: Flooded vault nightmare.
---
Water rose past Marcus's knees.
`
    );

    let tl = rebuildTimeline(dir);
    expect(tl.content).toContain('## Strand: main');
    expect(tl.content).toContain('## Strand: past_academy');
    expect(tl.content).toContain('## Unanchored / Liminal');

    // In main strand: unit_03 must appear BEFORE unit_02 because unit_02 is `after unit_03`
    const idxU1 = tl.content.indexOf('- [unit_01]');
    const idxU2 = tl.content.indexOf('- [unit_02]');
    const idxU3 = tl.content.indexOf('- [unit_03]');
    expect(idxU1).toBeGreaterThan(-1);
    expect(idxU3).toBeLessThan(idxU2);

    // Missing time_label omits ("...")
    expect(tl.content).toContain('- [unit_03] [] — Sirens echo across the harbor.');
    // Unanchored unit is under Unanchored / Liminal
    const idxUnanchoredHeader = tl.content.indexOf('## Unanchored / Liminal');
    const idxU5 = tl.content.indexOf('- [unit_05]');
    expect(idxU5).toBeGreaterThan(idxUnanchoredHeader);

    // Before silver_compass.md exists, unit_01 only has [marcus]
    expect(tl.content).toContain('- [unit_01] ("Rainy night") [marcus]');

    // Now add silver_compass.md and rebuild -> retroactively back-links unit_01 and unit_04!
    writeTextNormalized(
      path.join(dir, 'entities', 'silver_compass.md'),
      `---\nkind: artifact\n---\n## Invariants\n- Points toward magnetic north.\n`
    );
    tl = rebuildTimeline(dir);
    expect(tl.content).toContain('- [unit_01] ("Rainy night") [marcus, silver_compass]');
    expect(tl.content).toContain('- [unit_04] ("Ten years earlier") [marcus, silver_compass]');
  });

  test('6. Cycle detection failure in both TIMELINE.md and entity ## Epoch: DAGs', () => {
    const dir = createTempStoryRepo();

    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
relation: after unit_02
meaning: First paradox.
---
Loop A.
`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_02.md'),
      `---
strand: main
relation: after unit_01
meaning: Second paradox.
---
Loop B.
`
    );

    let lint = lintRepo(dir);
    expect(lint.ok).toBe(false);
    expect(lint.errors.some((e) => e.code === 'TIMELINE_CYCLE')).toBe(true);
    expect(() => rebuildTimeline(dir)).toThrow(/cycle/i);

    // Remove timeline cycle and test Entity Epoch DAG cycle
    fs.rmSync(path.join(dir, 'units', 'unit_01.md'));
    fs.rmSync(path.join(dir, 'units', 'unit_02.md'));

    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Left-handed.

## Epoch: past_harbor (after: main)
### Showrunner
- A
### Stage
- B

## Epoch: main (after: past_harbor)
### Showrunner
- C
### Stage
- D
`
    );

    lint = lintRepo(dir);
    expect(lint.ok).toBe(false);
    expect(lint.errors.some((e) => e.code === 'EPOCH_CYCLE')).toBe(true);
    expect(commitUnit(dir, 'unit_01').ok).toBe(false);
  });

  test('7. ## Invariants git diff guard blocks silent edits and allows [retcon] or debts.yaml link', () => {
    const dir = createTempStoryRepo();

    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Hazel eyes; left-handed.
- Birthmark behind right ear.
`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
meaning: Elena enters the tavern.
---
Elena shook rain from her coat.
`
    );
    expect(commitUnit(dir, 'unit_01').ok).toBe(true);

    // Silent edit of existing invariant line -> blocked
    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Blue eyes; left-handed.
- Birthmark behind right ear.
`
    );
    let lint = lintRepo(dir);
    expect(lint.ok).toBe(true);
    expect(lint.warnings.some((w) => w.code === 'INVARIANT_GUARD')).toBe(true);

    // Marked with [retcon] -> allowed
    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Blue eyes; left-handed. [retcon]
- Birthmark behind right ear.
`
    );
    lint = lintRepo(dir);
    expect(lint.ok).toBe(true);
    expect(commitUnit(dir, 'unit_02').ok).toBe(true);

    // Silent deletion of second invariant -> blocked
    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Blue eyes; left-handed. [retcon]
`
    );
    lint = lintRepo(dir);
    expect(lint.ok).toBe(true);
    expect(lint.warnings.some((w) => w.code === 'INVARIANT_GUARD')).toBe(true);

    // Linked to debts.yaml -> allowed
    writeTextNormalized(
      path.join(dir, 'debts.yaml'),
      `debts:
  - debt_id: retcon_01
    type: UNEXPLAINED_DEBT
    summary: Birthmark was theatrical makeup from unit_01.
    entities: [elena]
    status: RESOLVED
    created_unit: 1
    resolution: Removed invariant in unit_03.
`
    );
    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Blue eyes; left-handed. [retcon]
- Makeup scar note resolved ([[debts.yaml#retcon_01]]).
`
    );
    lint = lintRepo(dir);
    expect(lint.ok).toBe(true);
    expect(commitUnit(dir, 'unit_03').ok).toBe(true);
  }, 15000);

  test('8. staged/ -> units/ promotion and rollbackToUnit restoring exact prior state', () => {
    const dir = createTempStoryRepo();

    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Hazel eyes.
## Epoch: main
### Stage
- Calm and measured.
`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
meaning: Elena arrives at Pier 09.
---
Elena stepped onto the wet timber.
`
    );
    const c1 = commitUnit(dir, 'unit_01');
    expect(c1.ok).toBe(true);

    // Stage unit_02 in staged/
    writeTextNormalized(
      path.join(dir, 'staged', 'unit_02.md'),
      `---
strand: main
relation: after unit_01
meaning: Elena boards the ghost ship.
---
Elena boarded the ghost ship.
`
    );
    writeTextNormalized(
      path.join(dir, 'entities', 'ghost_ship.md'),
      `---
kind: vessel
---
## Invariants
- Rusted iron hull.
`
    );

    const promo = promoteStaged(dir, 'unit_02.md');
    expect(promo.from).toBe('staged/unit_02.md');
    expect(promo.to).toBe('units/unit_02.md');
    expect(fs.existsSync(path.join(dir, 'staged', 'unit_02.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'units', 'unit_02.md'))).toBe(true);

    const c2 = commitUnit(dir, 'unit_02');
    expect(c2.ok).toBe(true);
    expect(readTextNormalized(path.join(dir, 'units', 'TIMELINE.md'))).toContain('unit_02');
    expect(readTextNormalized(path.join(dir, 'entities', 'INDEX.md'))).toContain('ghost_ship');

    // Rollback to unit_01
    const rb = rollbackToUnit(dir, 'unit_01');
    expect(rb.ok).toBe(true);
    expect(rb.deletedTags).toContain('unit_02');
    expect(fs.existsSync(path.join(dir, 'units', 'unit_02.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'entities', 'ghost_ship.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'units', 'unit_01.md'))).toBe(true);
    expect(readTextNormalized(path.join(dir, 'units', 'TIMELINE.md'))).not.toContain('unit_02');
    expect(readTextNormalized(path.join(dir, 'entities', 'INDEX.md'))).not.toContain('ghost_ship');

    // Can re-commit a fresh unit_02 after pivot rollback
    writeTextNormalized(
      path.join(dir, 'units', 'unit_02.md'),
      `---
strand: main
relation: after unit_01
meaning: Elena walks away from Pier 09 instead.
---
Elena turned back toward the city lights.
`
    );
    const c2Pivot = commitUnit(dir, 'unit_02');
    expect(c2Pivot.ok).toBe(true);
  }, 15000);

  test('rebuildTimeline renders optional chapter_title section markers cleanly', () => {
    const dir = createTempStoryRepo();
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
chapter_title: One — Salt and Fog
meaning: Elena arrives at the pier.
---
The harbor lamps flickered.
`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_02.md'),
      `---
strand: main
relation: after unit_01
meaning: She checks the mooring rope.
---
The rope was frayed.
`
    );
    const tl = rebuildTimeline(dir);
    expect(tl.content).toContain('## Strand: main\n### One — Salt and Fog\n- [unit_01] [] — Elena arrives at the pier.\n- [unit_02] [] — She checks the mooring rope.');
  });

  test('subsumes fragment pointers when whole entity file is expanded (in either order)', () => {
    const dir = createTempStoryRepo();
    writeTextNormalized(
      path.join(dir, 'entities', 'kethra.md'),
      `---\nkind: character\nstatus: active\naliases: []\nlinks: []\n---\n\n## Epoch: main\n### Showrunner\n- Secret motive.\n\n### Stage\n- Calm mediator.\n`
    );

    writeTextNormalized(
      path.join(dir, 'desk_showrunner.md'),
      '# Showrunner Desk\n\n- [[entities/kethra.md]]\n- [[entities/kethra.md#main/Showrunner]]\n'
    );
    expect(expandDesk(dir, 'desk_showrunner.md', { audience: 'showrunner' }).items).toHaveLength(1);

    writeTextNormalized(
      path.join(dir, 'desk_showrunner.md'),
      '# Showrunner Desk\n\n- [[entities/kethra.md#main/Showrunner]]\n- [[entities/kethra.md]]\n'
    );
    const reverse = expandDesk(dir, 'desk_showrunner.md', { audience: 'showrunner' });
    expect(reverse.items).toHaveLength(1);
    expect(reverse.items[0]!.resolvedPointer).toBe('[[entities/kethra.md]]');
  });

  test('avoids false-positive bare-word tagging on generic setting slugs like world while still matching proper names and explicit wikilinks', () => {
    const dir = createTempStoryRepo();
    writeTextNormalized(
      path.join(dir, 'entities', 'world.md'),
      `---\nkind: setting\nstatus: active\naliases: []\nlinks: []\n---\n\n## Invariants\n- Harsh world.\n`
    );
    writeTextNormalized(
      path.join(dir, 'entities', 'ironhaven.md'),
      `---\nkind: setting\nstatus: active\naliases: []\nlinks: []\n---\n\n## Invariants\n- Port city.\n`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---\nstrand: main\nrelation: unanchored\nmeaning: Ordinary prose\n---\n\nIn this world, Ironhaven smelled of brine.\n`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_02.md'),
      `---\nstrand: main\nrelation: after unit_01\nmeaning: Explicit link\n---\n\nSee [[entities/world.md]] rules.\n`
    );

    const timeline = rebuildTimeline(dir);
    expect(timeline.content).toContain('[unit_01] [ironhaven] — Ordinary prose');
    expect(timeline.content).not.toContain('[unit_01] [ironhaven, world] — Ordinary prose');
    expect(timeline.content).toContain('[unit_02] [world] — Explicit link');
  });
});
