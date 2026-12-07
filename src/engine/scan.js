export function buildPlan(profile) {
  const buckets = new Map();
  const byPosition = [...profile.items].sort((a, b) => a.row - b.row || a.col - b.col);
  for (const item of byPosition) {
    const key = profile.mode === 'rows' ? String(item.row) : item.group;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  return Array.from(buckets, ([key, items]) => ({
    id: profile.mode + ':' + key,
    label: profile.mode === 'rows' ? '第 ' + key + ' 行' : key,
    items,
  }));
}

export class ScanClock {
  constructor(plan, dwell, time, grace = 0) {
    this.plan = plan;
    this.dwell = dwell;
    this.grace = Number.isInteger(grace) && grace > 0 ? grace : 0;
    this.branch = null;
    this.index = 0;
    this.deadline = time + dwell;
    this.remaining = null;
    // 本次按住期间锁定的选择目标；短按释放时由 activate 消费。
    this.lock = null;
  }

  current() {
    const branch = this.plan[this.branch ?? this.index];
    return this.branch === null
      ? {kind: 'branch', id: branch.id, ids: branch.items.map(item => item.id)}
      : {kind: 'item', id: branch.items[this.index].id, ids: [branch.items[this.index].id]};
  }

  cursor(time) {
    return {
      branch: this.branch === null ? null : this.plan[this.branch].id,
      ...this.current(),
      remaining: this.remaining ?? Math.max(0, this.deadline - time),
    };
  }

  // 当前层的轮转序列：根层是分支，进组后是组内项目。
  layerSequence() {
    return this.branch === null ? this.plan : this.plan[this.branch].items;
  }

  advance(time) {
    if (this.remaining !== null || time < this.deadline) return null;
    const from = this.current().id;
    const first = this.deadline;
    const steps = Math.floor((time - first) / this.dwell) + 1;
    const size = this.layerSequence().length;
    this.index = (this.index + steps) % size;
    this.deadline += steps * this.dwell;
    return {from, to: this.current().id, first, steps};
  }

  freeze(time) {
    this.remaining ??= Math.max(0, this.deadline - time);
  }

  resume(time) {
    if (this.remaining === null) return;
    this.deadline = time + this.remaining;
    this.remaining = null;
    // 暂停/恢复后，早先按压锁定的宽限目标一律作废。
    this.lock = null;
  }

  // 按下时刻冻结游标，并解析这一次短按真正要选的位置。
  // 宽限只认当前层最近一次离开的位置：即使一次迟到跨过多个边界，
  // 也最多回退一格到刚离开的那个，绝不追溯更早的位置。
  lockPress(time) {
    this.freeze(time);
    const sequence = this.layerSequence();
    const index = this.index;
    const current = sequence[index];
    // 运行态下 deadline 是当前区间的结束边界，前一个边界即当前格的起点。
    const startedAt = this.deadline - this.dwell;
    const late = Math.max(0, time - startedAt);
    const previousIndex = (index - 1 + sequence.length) % sequence.length;
    const departed = sequence[previousIndex];
    const hit = this.grace > 0 && late > 0 && late <= this.grace && sequence.length > 1;
    this.lock = {
      grace: hit,
      late,
      graceLimit: this.grace,
      atRoot: this.branch === null,
      currentId: current.id,
      targetId: hit ? departed.id : current.id,
      targetIndex: hit ? previousIndex : index,
      departedId: departed.id,
    };
    return this.lock;
  }

  activate(time) {
    const lock = this.lock;
    this.lock = null;
    if (this.branch === null) {
      // 根层短按进入分支；宽限命中时进入同层刚离开的上一个分支。
      const enterIndex = lock?.grace && lock.atRoot ? lock.targetIndex : this.index;
      const branch = this.plan[enterIndex];
      this.branch = enterIndex;
      this.index = 0;
      this.rearm(time);
      return {kind: 'enter', id: branch.id, grace: lock?.grace ? lock : null};
    }
    // 组内短按选择项目并退回根层；宽限命中时选刚离开的上一个项目。
    const item = this.plan[this.branch].items[this.index];
    const selectedId = lock?.grace && !lock.atRoot ? lock.targetId : item.id;
    this.index = this.branch;
    this.branch = null;
    this.rearm(time);
    return {kind: 'select', id: selectedId, grace: lock?.grace ? lock : null};
  }

  leave(time) {
    if (this.branch === null) return null;
    const id = this.plan[this.branch].id;
    this.index = this.branch;
    this.branch = null;
    this.rearm(time);
    return {kind: 'back', id};
  }

  rearm(time) {
    this.remaining = null;
    this.lock = null;
    this.deadline = time + this.dwell;
  }
}
