import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { validateProfile, saveProfile } from '../src/profile.js';
import { Practice } from '../src/practice.js';
import { rehearseGoals } from '../studio/plan/rehearsal.js';

const example = JSON.parse(readFileSync(new URL('../samples/desk.json', import.meta.url), 'utf8'));
const profile = overrides => validateProfile({...example, ...overrides});

function press(run, downAt, hold = 100, code = 'Space') {
  assert.equal(run.keyDown(code, false, downAt), true);
  assert.equal(run.keyUp(code, downAt + hold), true);
}

function eventsOf(run, kind) {
  return run.journal.events.filter(event => event.kind === kind);
}

test('grace defaults to off and the press-time cell keeps the old semantics', () => {
  const run = new Practice(example, 0);
  assert.equal(run.profile.grace, 0);
  assert.equal(run.scan.grace, 0);
  press(run, 950, 100); // boundary at 900 moved root rows:1 -> rows:2
  const enter = eventsOf(run, 'enter')[0];
  assert.deepEqual(enter.detail, {id: 'rows:2'});
  assert.equal(run.chosen.length, 0);
});

test('root-level grace enters the branch that just left within the window', () => {
  const run = new Practice(profile({grace: 200}), 0);
  press(run, 950, 100); // 50 ms after the rows:1 -> rows:2 boundary
  const enter = eventsOf(run, 'enter')[0];
  assert.equal(enter.detail.id, 'rows:1');
  assert.deepEqual(enter.detail.grace, {
    target: 'rows:1', current: 'rows:2', departed: 'rows:1',
    late: 50, limit: 200, layer: 'root',
  });
  assert.equal(run.scan.branch, 0);
  assert.equal(run.scan.index, 0);
  const down = eventsOf(run, 'down')[0];
  const up = eventsOf(run, 'up').find(event => event.detail.kind === 'short');
  assert.equal(down.detail.grace.target, 'rows:1');
  assert.equal(up.detail.grace.target, 'rows:1');
});

test('past the grace window the press selects the current cell', () => {
  const run = new Practice(profile({grace: 40}), 0);
  press(run, 950, 100); // late 50 > 40
  const enter = eventsOf(run, 'enter')[0];
  assert.equal(enter.detail.id, 'rows:2');
  assert.equal('grace' in enter.detail, false);
});

test('grace edge: the limit is inclusive, but the exact beat belongs to the new cell', () => {
  const atLimit = new Practice(profile({grace: 50}), 0);
  press(atLimit, 950, 100); // late exactly 50
  assert.equal(eventsOf(atLimit, 'enter')[0].detail.id, 'rows:1');

  const justOver = new Practice(profile({grace: 49}), 0);
  press(justOver, 950, 100); // late 50 > 49
  assert.equal(eventsOf(justOver, 'enter')[0].detail.id, 'rows:2');

  const exactBeat = new Practice(profile({grace: 200}), 0);
  press(exactBeat, 900, 100); // press exactly on the boundary (left-closed interval)
  const enter = eventsOf(exactBeat, 'enter')[0];
  assert.equal(enter.detail.id, 'rows:2');
  assert.equal('grace' in enter.detail, false);
});

test('item-level grace selects the previous item and scores the target', () => {
  const run = new Practice(profile({grace: 200, targets: ['strip']}), 0);
  press(run, 0, 100); // on-beat enter into 第 1 行; inner boundaries anchor at 100
  assert.equal(run.scan.current().id, 'lamp');
  press(run, 3750, 100); // merges four crossings; the last (3700) left strip
  assert.deepEqual(run.chosen, [{
    id: 'strip', goal: 'strip', match: true,
    grace: {target: 'strip', current: 'lamp', departed: 'strip', late: 50, limit: 200, layer: 'branch'},
  }]);
  assert.equal(run.targetIndex, 1);
  const select = eventsOf(run, 'select')[0];
  assert.equal(select.detail.id, 'strip');
  assert.equal(select.detail.grace.target, 'strip');
  const up = eventsOf(run, 'up').filter(event => event.detail.kind === 'short').at(-1);
  assert.equal(up.detail.grace.departed, 'strip');

  const report = run.export();
  assert.equal(report.profile.grace, 200);
  assert.equal(report.events.every((event, index) => event.seq === index + 1), true);
  const exportedSelect = report.events.find(event => event.kind === 'select');
  assert.equal(exportedSelect.detail.grace.target, 'strip');
  report.events[0].cursor.ids.push('bogus');
  assert.equal(run.export().events[0].cursor.ids.includes('bogus'), false);
});

test('one late press crossing many merged rounds grants only the last departed position', () => {
  const run = new Practice(profile({grace: 400}), 0);
  press(run, 3000, 100); // root crossings at 900/1800/2700: one full round plus one
  const advance = eventsOf(run, 'advance')[0];
  assert.deepEqual({first: advance.detail.first, steps: advance.detail.steps}, {first: 900, steps: 3});
  const enter = eventsOf(run, 'enter')[0];
  assert.equal(enter.detail.id, 'rows:3'); // the branch that left at the last boundary 2700
  assert.equal(enter.detail.grace.target, 'rows:3');
  assert.equal(enter.detail.grace.late, 300);
  assert.equal(eventsOf(run, 'advance').length, 1); // all crossings merged into one step report

  const expired = new Practice(profile({grace: 200}), 0);
  press(expired, 3000, 100); // late 300 > 200 -> current (wrapped) rows:1
  const expiredEnter = eventsOf(expired, 'enter')[0];
  assert.equal(expiredEnter.detail.id, 'rows:1');
  assert.equal('grace' in expiredEnter.detail, false);
});

test('a brief release discards the grace lock and the earlier press never selects', () => {
  const run = new Practice(profile({grace: 200}), 0);
  assert.equal(run.keyDown('Space', false, 950), true); // grace lock points at rows:1
  assert.equal(run.keyUp('Space', 980), true); // 30 ms < minHold 75
  assert.equal(eventsOf(run, 'up').at(-1).detail.kind, 'brief');
  assert.deepEqual(run.chosen, []);
  assert.equal(run.scan.lock, null);
  assert.ok(eventsOf(run, 'brief').length === 1);
  assert.equal(eventsOf(run, 'enter').length, 0);
  assert.equal(eventsOf(run, 'select').length, 0);

  press(run, 1830, 100); // fresh press at the resumed boundary, exact beat -> normal
  const enters = eventsOf(run, 'enter');
  assert.equal(enters.length, 1);
  assert.equal(enters[0].detail.id, 'rows:3');
  assert.equal('grace' in enters[0].detail, false);
});

test('a long-press back discards the branch-level grace lock without selecting', () => {
  const run = new Practice(profile({grace: 200}), 0);
  press(run, 0, 100); // enter 第 1 行
  assert.equal(run.scan.branch, 0);
  run.keyDown('Space', false, 2000); // late press whose lock would grant strip
  assert.equal(run.scan.lock.grace, true);
  assert.equal(run.scan.lock.targetId, 'strip');
  assert.equal(run.keyUp('Space', 2700), true); // 700 ms >= longHold 650 -> back
  assert.equal(eventsOf(run, 'up').filter(event => event.detail.kind === 'long').length, 1);
  assert.equal(run.scan.branch, null);
  assert.equal(run.scan.lock, null);
  assert.deepEqual(run.chosen, []);
  assert.equal(eventsOf(run, 'back')[0].detail.id, 'rows:1');

  press(run, 2700, 100); // new press on the freshly rearmed root branch
  assert.deepEqual(eventsOf(run, 'enter').map(event => event.detail.id), ['rows:1', 'rows:1']);
  assert.equal(eventsOf(run, 'select').length, 0);
});

test('pause cancels a held grace press and resume clears the lock', () => {
  const run = new Practice(profile({grace: 200}), 0);
  run.keyDown('Space', false, 950);
  assert.equal(run.scan.lock.grace, true);
  run.pause(970, 'blur');
  assert.equal(run.phase, 'paused');
  assert.equal(run.input.downAt, null);
  assert.ok(eventsOf(run, 'cancel').length === 1);
  assert.ok(eventsOf(run, 'pause').length === 1);

  run.resume(5000);
  assert.equal(run.phase, 'running');
  assert.equal(run.scan.lock, null);
  assert.equal(run.keyUp('Space', 5100), false); // the canceled press cannot release-select
  assert.deepEqual(run.chosen, []);
  assert.equal(eventsOf(run, 'enter').length, 0);

  press(run, 5850, 100); // recovered cursor boundary at 5850
  assert.equal(eventsOf(run, 'enter')[0].detail.id, 'rows:3');
});

test('grace applies per layer in groups mode and validation persists the setting', () => {
  const run = new Practice(profile({mode: 'groups', grace: 200}), 0);
  press(run, 950, 100); // root moves 照明 -> 提示; grace grants the previous group
  const enter = eventsOf(run, 'enter')[0];
  assert.equal(enter.detail.id, 'groups:照明');
  assert.equal(enter.detail.grace.layer, 'root');

  const storage = new Map();
  const store = {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value)};
  const saved = saveProfile(store, {...example, grace: 800});
  assert.equal(saved.grace, 800);
  assert.equal(validateProfile(JSON.parse(storage.get('switchscan.profile.v1'))).grace, 800);

  assert.equal(profile({grace: 0}).grace, 0);
  assert.equal(profile({grace: 5000}).grace, 5000);
  assert.equal(validateProfile({...example, graceMs: 250}).grace, 250);
  for (const bad of [-1, 5001, 1.2, '200']) {
    assert.throws(() => validateProfile({...example, grace: bad}), /过拍宽限/);
  }
});

test('the studio native rehearsal stays aligned when grace is configured but presses are on beat', () => {
  const planned = {...example, grace: 200, targets: ['strip', 'strip', 'flag', 'lamp', 'timer']};
  const result = rehearseGoals(planned, 200);
  assert.equal(result.complete, true, result.failure || 'rehearsal should complete');
  assert.deepEqual(result.rows.map(row => row.actual), planned.targets);
  assert.equal(result.trace.summary.phase, 'stopped');
  // Idealized trial presses land exactly on boundaries (late = 0), so no grace redirect.
  assert.ok(result.trace.events.every(event => !event.detail?.grace));
});
