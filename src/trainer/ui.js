import { loadProfile, saveProfile } from '../config/profile.js';
import { buildPlan } from '../engine/scan.js';
import { Practice } from '../engine/practice.js';
import { EVENT_LABELS } from '../trace/journal.js';

const $ = id => document.getElementById(id);
const surface = $('surface');
const form = $('profile');
const controls = form.elements;
const keyLabels = {Space: '空格', Enter: 'Enter', KeyJ: 'J', KeyK: 'K'};
const phases = {running: '扫描中', paused: '已暂停', stopped: '已结束'};
const storage = {
  getItem: key => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
};

let sample;
let saved;
let draftBase;
let practice;
let frameId;
let renderedEventCount = -1;
let activeId;
let cells = new Map();
let branches = new Map();
let displayProfile;

function node(tag, text) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}

function nameOf(id) {
  return displayProfile.items.find(item => item.id === id)?.label
    ?? branches.get(id)?.label ?? id;
}

function fillEditor(profile) {
  draftBase = profile;
  for (const field of ['name', 'mode', 'key', 'dwell', 'minHold', 'longHold', 'grace']) {
    controls.namedItem(field).value = profile[field];
  }
  $('edit-items').replaceChildren(...profile.items.map(item => {
    const row = node('tr');
    row.dataset.id = item.id;
    for (const [field, heading] of [['label', '名称'], ['row', '行'], ['col', '列'], ['group', '组']]) {
      const cell = node('td');
      const input = node('input');
      input.dataset.field = field;
      input.value = item[field];
      input.required = true;
      input.setAttribute('aria-label', item.label + ' · ' + heading);
      if (field === 'row' || field === 'col') {
        input.type = 'number';
        input.min = '1';
        input.max = '8';
      } else {
        input.maxLength = 24;
      }
      cell.append(input);
      row.append(cell);
    }
    return row;
  }));
}

function readEditor() {
  const draft = {...draftBase};
  for (const field of ['name', 'mode', 'key']) draft[field] = controls.namedItem(field).value;
  for (const field of ['dwell', 'minHold', 'longHold', 'grace']) {
    draft[field] = controls.namedItem(field).valueAsNumber;
  }
  draft.items = Array.from($('edit-items').rows, row => {
    const value = {id: row.dataset.id};
    for (const input of row.querySelectorAll('input')) {
      value[input.dataset.field] = input.type === 'number' ? input.valueAsNumber : input.value;
    }
    return value;
  });
  return draft;
}

function drawLayout(profile, plan) {
  displayProfile = profile;
  activeId = undefined;
  cells = new Map();
  const width = Math.max(...profile.items.map(item => item.col));
  $('board').style.gridTemplateColumns = 'repeat(' + width + ', minmax(0, 1fr))';
  $('board').replaceChildren(...profile.items.map(item => {
    const cell = node('div', item.label);
    cell.className = 'cell';
    cell.style.gridArea = item.row + ' / ' + item.col;
    cell.dataset.item = item.id;
    cells.set(item.id, cell);
    return cell;
  }));
  branches = new Map();
  $('plan').replaceChildren(...plan.map((branch, index) => {
    const row = node('tr');
    row.append(node('td', String(index + 1)), node('td', branch.label),
      node('td', branch.items.map(item => item.label).join(' → ')));
    branches.set(branch.id, {label: branch.label, row});
    return row;
  }));
  $('plan-label').textContent = profile.name + ' · ' + (profile.mode === 'rows' ? '行 → 列' : '组 → 项');
  $('switch-guide').textContent = keyLabels[profile.key] + '是本轮开关键。聚焦板面后，短按进入或选择，长按退层或暂停，Esc 暂停。'
    + (profile.grace > 0
      ? '过拍宽限 ' + profile.grace + ' ms：节拍刚过的宽限内短按，选同层刚离开的上一格；超出宽限则选按下时的当前格；一次迟到跨过多格也只回退一格。'
      : '');
}

function showCursor(cursor) {
  if (cursor?.id === activeId) return;
  activeId = cursor?.id;
  const visible = new Set(cursor?.ids);
  for (const [id, cell] of cells) cell.toggleAttribute('data-active', visible.has(id));
  for (const [id, branch] of branches) {
    if (id === (cursor?.branch ?? cursor?.id)) branch.row.setAttribute('aria-current', 'true');
    else branch.row.removeAttribute('aria-current');
  }
}

function graceNote(grace) {
  if (!grace) return '';
  return ' · 宽限选上一格 ' + nameOf(grace.target)
    + '（迟到 ' + Math.round(grace.late) + ' / 宽限 ' + grace.limit + ' ms）';
}

function eventDetail(event) {
  const {detail, cursor} = event;
  const target = nameOf(cursor.id);
  switch (event.kind) {
    case 'advance': return nameOf(detail.from) + ' → ' + nameOf(detail.to) + ' · ' + detail.steps + ' 步';
    case 'down': return target + graceNote(detail.grace);
    case 'up': return detail.duration.toFixed(0) + ' ms · ' + target + graceNote(detail.grace);
    case 'select': return nameOf(detail.id) + (detail.goal ? (detail.match ? ' · 命中' : ' · 未命中') : '')
      + graceNote(detail.grace);
    case 'enter':
    case 'back': return nameOf(detail.id) + graceNote(detail.grace);
    case 'cancel':
    case 'pause': return target + ' · ' + ({
      blur: '窗口失焦', focus: '离开板面', hidden: '页面隐藏', stop: '结束',
      'long-press': '长按', escape: 'Esc', button: '暂停按钮',
    }[detail.reason] ?? detail.reason);
    default: return target;
  }
}

function drawTrace() {
  const events = practice?.journal.events ?? [];
  if (events.length === renderedEventCount) return;
  renderedEventCount = events.length;
  $('trace-count').textContent = events.length > 40
    ? '显示最近 40 条，共 ' + events.length + ' 条。下载包含整轮轨迹。'
    : events.length ? events.length + ' 条事件，时间以本轮开始为零点。' : '开始练习后在这里核对输入和选择。';
  $('trace').replaceChildren(...events.slice(-40).reverse().map(event => {
    const row = node('tr');
    for (const value of [event.seq, event.at.toFixed(0) + ' ms', EVENT_LABELS[event.kind], eventDetail(event)]) {
      row.append(node('td', String(value)));
    }
    return row;
  }));
}

function setText(id, value) {
  if ($(id).textContent !== value) $(id).textContent = value;
}

function graceCursor(lock, raw) {
  if (lock.atRoot) {
    const branch = practice.plan[lock.targetIndex];
    return {branch: null, kind: 'branch', id: branch.id, ids: branch.items.map(item => item.id),
      remaining: raw.remaining};
  }
  const branch = practice.plan[practice.scan.branch];
  return {branch: branch.id, kind: 'item', id: lock.targetId, ids: [lock.targetId],
    remaining: raw.remaining};
}

function render() {
  const phase = practice?.phase;
  const active = phase === 'running';
  $('pause').disabled = !active;
  $('resume').disabled = phase !== 'paused';
  $('stop').disabled = !phase || phase === 'stopped';
  $('download').disabled = !phase;
  setText('phase', phases[phase] ?? '准备');
  const rawCursor = practice?.scan.cursor(practice.now);
  const graceLock = active && practice.input.downAt !== null && practice.scan.lock?.grace
    ? practice.scan.lock : null;
  const cursor = graceLock ? graceCursor(graceLock, rawCursor) : rawCursor;
  showCursor(phase === 'stopped' ? null : cursor);
  surface.toggleAttribute('data-grace-lock', Boolean(graceLock));
  const remainder = phase === 'stopped' ? 0 : (cursor?.remaining ?? 0);
  $('meter').max = displayProfile.dwell;
  $('meter').value = remainder;
  setText('remaining', cursor && phase !== 'stopped' ? Math.ceil(remainder) + ' ms' : '');
  const goal = displayProfile.targets[practice?.targetIndex ?? 0];
  setText('target', goal ? '下一目标 · ' + nameOf(goal)
    : displayProfile.targets.length ? '已命中全部目标，可继续自由练习' : '自由练习');
  let cue = '';
  if (active) {
    if (practice.input.downAt !== null) {
      cue = '开关按住 · ' + nameOf(cursor.id) + (graceLock ? ' · 过拍宽限，松开选上一格' : '');
    }
  } else if (phase === 'paused') {
    cue = '暂停在 ' + nameOf(cursor.id);
  }
  setText('cue', cue);
  const last = practice?.chosen.at(-1);
  setText('last-choice', last ? '最近选择 · ' + nameOf(last.id) +
    (last.goal ? (last.match ? '（命中）' : '（未命中）') : '') +
    (last.grace ? '（过拍宽限）' : '') : '尚未选择项目');
  drawTrace();
}

function frame() {
  practice.tick(performance.now());
  render();
  if (practice.phase === 'running') frameId = requestAnimationFrame(frame);
}

function pause(reason) {
  if (practice?.phase !== 'running') return;
  practice.pause(performance.now(), reason);
  cancelAnimationFrame(frameId);
  render();
}

function begin() {
  cancelAnimationFrame(frameId);
  practice = new Practice(saved, performance.now());
  drawLayout(practice.profile, practice.plan);
  renderedEventCount = -1;
  render();
  surface.focus();
  frameId = requestAnimationFrame(frame);
}

surface.addEventListener('keydown', event => {
  if (practice?.phase !== 'running' || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.code === 'Escape') {
    event.preventDefault();
    pause('escape');
  } else if (event.code === practice.profile.key) {
    event.preventDefault();
    practice.keyDown(event.code, event.repeat, performance.now());
    render();
  }
});

surface.addEventListener('keyup', event => {
  if (practice?.phase !== 'running' || event.code !== practice.profile.key) return;
  event.preventDefault();
  practice.keyUp(event.code, performance.now());
  if (practice.phase !== 'running') cancelAnimationFrame(frameId);
  render();
});

surface.addEventListener('blur', () => pause('focus'));
window.addEventListener('blur', () => pause('blur'));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) pause('hidden');
});

$('start').addEventListener('click', begin);
$('pause').addEventListener('click', () => pause('button'));
$('resume').addEventListener('click', () => {
  practice.resume(performance.now());
  surface.focus();
  render();
  frameId = requestAnimationFrame(frame);
});
$('stop').addEventListener('click', () => {
  cancelAnimationFrame(frameId);
  practice.stop(performance.now());
  render();
});
$('download').addEventListener('click', () => {
  const report = practice.export();
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], {type: 'application/json'}));
  const link = node('a');
  link.download = 'switchscan-trace.json';
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('sample').addEventListener('click', () => {
  fillEditor(sample);
  setText('save-status', '已填入示例草稿。保存后可用于新一轮。');
});
form.addEventListener('submit', event => {
  event.preventDefault();
  try {
    saved = saveProfile(storage, readEditor());
    fillEditor(saved);
    if (!practice) {
      drawLayout(saved, buildPlan(saved));
      render();
    }
    setText('save-status', practice ? '已保存。下一轮使用新方案。' : '已保存本机方案。');
  } catch (error) {
    setText('save-status', '保存失败 · ' + error.message);
  }
});

try {
  const response = await fetch('/samples/desk.json');
  if (!response.ok) throw new Error('示例加载失败');
  sample = await response.json();
  const {profile, warning} = loadProfile(storage, sample);
  saved = profile;
  fillEditor(saved);
  drawLayout(saved, buildPlan(saved));
  render();
  setText('save-status', warning);
  for (const id of ['start', 'sample', 'save']) $(id).disabled = false;
} catch (error) {
  setText('target', '无法打开扫描方案 · ' + error.message);
}
