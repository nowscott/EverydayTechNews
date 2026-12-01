import test from 'node:test';
import assert from 'node:assert/strict';
import { dueAtPremium, nextRun, policy, quietNow, pidIsScheduler, lockHeldByOther, maintenanceRound } from '../src/daemon.ts';

const at = (h: number, m: number, s = 0) => new Date(2026, 10, 22, h, m, s);
const hm = (d: Date) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');

test('清晨 04:00-06:15 用 5 分钟续跑节奏', () => {
  assert.equal(dueAtPremium(at(4, 0)), true);
  assert.equal(dueAtPremium(at(5, 45)), true);
  assert.equal(dueAtPremium(at(6, 14)), false);
  assert.equal(dueAtPremium(at(6, 15)), true);
});

test('白天 07-22 点每 30 分钟', () => {
  assert.equal(dueAtPremium(at(7, 0)), true);
  assert.equal(dueAtPremium(at(16, 30)), true);
  assert.equal(dueAtPremium(at(22, 0)), true);
  assert.equal(dueAtPremium(at(16, 15)), false);
});

test('夜间 23:00-04:00 每 15 分钟跑一轮写稿', () => {
  for (const [h, m] of [[23, 0], [23, 15], [23, 45], [0, 0], [0, 15], [2, 45], [3, 0], [3, 45]]) {
    assert.equal(dueAtPremium(at(h, m)), true, `${h}:${m} 应触发`);
  }
  for (const [h, m] of [[23, 5], [0, 20], [2, 50]]) assert.equal(dueAtPremium(at(h, m)), false, `${h}:${m} 不应触发`);
});

test('quietNow 覆盖 23:00-03:59', () => {
  for (const h of [23, 0, 3]) assert.equal(quietNow(at(h, 10)), true);
  for (const h of [4, 12, 22]) assert.equal(quietNow(at(h, 10)), false);
});

test('nextRun 对齐到下一个节奏边界', () => {
  assert.equal(hm(nextRun(at(16, 48))), '17:00');
  assert.equal(hm(nextRun(at(4, 1))), '04:05');
  assert.equal(hm(nextRun(at(6, 14, 30))), '06:15');
  assert.equal(hm(nextRun(at(22, 31))), '23:00');
  assert.equal(hm(nextRun(at(23, 1))), '23:15');
  assert.equal(hm(nextRun(at(2, 59))), '03:00');
});

test('nextRun 永远晚于当前时刻且清零秒', () => {
  for (let m = 0; m < 60; m += 7) {
    const now = at(16, m, 30);
    const next = nextRun(now);
    assert.ok(next.getTime() > now.getTime());
    assert.equal(next.getSeconds(), 0);
    assert.equal(next.getMilliseconds(), 0);
  }
});

test('policy 文案与节奏一致', () => {
  assert.equal(policy(), '04-06:05m,06:30,07-23:30m,night:23-04:15m');
});

test('锁里的 pid 必须确认是调度进程', () => {
  assert.equal(pidIsScheduler(7, () => 'node\0packages/news-engine/src/daemon.ts\0'), true);
  assert.equal(pidIsScheduler(7, () => 'node\0server.js\0'), false);
  assert.equal(pidIsScheduler(0, () => 'x'), false);
  assert.equal(lockHeldByOther(8, 8, () => true), false);
  assert.equal(lockHeldByOther(8, 7, () => true), true);
  assert.equal(lockHeldByOther(0, 7, () => true), false);
});

test('只有 03:00 的轮次请求维护模式，清理与完整 checkpoint 才不会被跳过', () => {
  assert.equal(maintenanceRound(at(3, 0)), true);
  for (const [h, m] of [[3, 30], [23, 0], [0, 0], [2, 59], [4, 0], [10, 30]]) {
    assert.equal(maintenanceRound(at(h, m)), false, `${h}:${m} 不应走维护模式`);
  }
  // 03:00 必须是调度节奏里的有效时刻，否则这轮永远不会发生。
  assert.equal(dueAtPremium(at(3, 0)), true);
});
