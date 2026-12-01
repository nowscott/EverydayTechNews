import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'etn-journal-'));

test('基线 + 增量日志能恢复到崩溃前的最后一条写入', () => {
  const root = dir();
  try {
    const store = new Store(root, false, false, { sqlitePrimary: true, lightCheckpoint: true });
    store.run('INSERT INTO calls (id,day,job,reserved,cost,status) VALUES (?,?,?,?,?,?)', 1, '2026-12-01', 'job-a', 0.02, 0.01, 'settled');
    store.run('INSERT INTO issues VALUES (?,?)', 'issue-1', JSON.stringify({ id: 'issue-1', day: '2026-12-01', subject: '早报', articles: [] }));
    store.checkpoint(true);
    // 基线之后（白天）继续写：这些就是以前会丢掉的部分。
    store.run('INSERT INTO calls (id,day,job,reserved,cost,status) VALUES (?,?,?,?,?,?)', 2, '2026-12-01', 'job-b', 0.03, 0.02, 'response_received');
    store.run('UPDATE calls SET cost=? WHERE id=?', 0.99, 1);
    store.run('INSERT INTO issues VALUES (?,?)', 'issue-2', JSON.stringify({ id: 'issue-2', day: '2026-12-01', subject: '早报', articles: [] }));
    store.flushJournal();
    store.db.close();
    rmSync(join(root, 'state.sqlite3'));
    const restored = new Store(root, false, false, { sqlitePrimary: true, lightCheckpoint: true });
    try {
      assert.equal(Number(restored.one('SELECT count(*) AS n FROM calls')?.n), 2);
      assert.equal(Number(restored.one('SELECT cost FROM calls WHERE id=?', 1)?.cost), 0.99);
      assert.equal(Number(restored.one('SELECT count(*) AS n FROM issues')?.n), 2);
      assert.deepEqual(restored.journalErrors, []);
    } finally { restored.db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('全量基线写完后增量日志归零，不会重复回放', () => {
  const root = dir();
  try {
    const store = new Store(root, false, false, { sqlitePrimary: true, lightCheckpoint: true });
    try {
      store.run('INSERT INTO calls (id,day,job,reserved,cost,status) VALUES (?,?,?,?,?,?)', 1, '2026-12-01', 'job-a', 0.02, 0.01, 'settled');
      store.checkpoint(true);
      store.run('INSERT INTO calls (id,day,job,reserved,cost,status) VALUES (?,?,?,?,?,?)', 2, '2026-12-01', 'job-b', 0.03, 0.02, 'settled');
      store.flushJournal();
      const journal = join(root, 'durable/state-journal.jsonl');
      assert.ok(statSync(journal).size > 0, '基线之后的写入必须落进增量日志');
      store.checkpoint(true);
      assert.equal(statSync(journal).size, 0, '基线已覆盖全部内容，日志要清空');
      const marker = JSON.parse(readFileSync(join(root, 'durable/state-journal.json'), 'utf8'));
      assert.equal(marker.kind, 'state_journal');
    } finally { store.db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('没有主库也没有日志时按基线恢复，日志缺失不会阻断启动', () => {
  const root = dir();
  try {
    const store = new Store(root, false, false, { sqlitePrimary: true, lightCheckpoint: true });
    store.run('INSERT INTO calls (id,day,job,reserved,cost,status) VALUES (?,?,?,?,?,?)', 1, '2026-12-01', 'job-a', 0.02, 0.01, 'settled');
    store.checkpoint(true);
    store.db.close();
    rmSync(join(root, 'state.sqlite3'));
    rmSync(join(root, 'durable/state-journal.jsonl'), { force: true });
    const restored = new Store(root, false, false, { sqlitePrimary: true, lightCheckpoint: true });
    try {
      assert.equal(Number(restored.one('SELECT count(*) AS n FROM calls')?.n), 1);
      assert.equal(existsSync(join(root, 'durable/state.json')), true);
    } finally { restored.db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
