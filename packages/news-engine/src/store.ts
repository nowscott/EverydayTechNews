import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, readSync, statSync, writeFileSync, readdirSync, rmSync, unlinkSync, lstatSync, existsSync, openSync, closeSync, fsyncSync, renameSync, copyFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import * as tar from 'tar';
import { JSONParser } from '@streamparser/json';
import { atomic, command, contained, digest, pyjson, read, stamp, day, type Row } from './core.ts';

const TABLES = ['articles', 'observations', 'jobs', 'issues', 'calls', 'meta'];
const listFiles = (root: string): string[] => files(root);

export function files(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    if (entry.isSymbolicLink()) throw new Error('symlink_in_state');
    return entry.isDirectory() ? files(root + '/' + entry.name) : [root + '/' + entry.name];
  });
}
export class Store {
  localAuthority: boolean;
  get authoritative(): boolean { return this.syncGit || this.localAuthority; }
  root: string; syncGit: boolean; db: DatabaseSync; objects: Row; missing: string[] = [];
  mode: { sqlitePrimary: boolean; lightCheckpoint: boolean };
  /** 增量日志：每条写操作追加一行，state.json 只在夜间全量重写时更新基线，崩溃最多丢一个 flush 周期。 */
  journalBase = 0; journalBuffer: string[] = []; journalBytes = 0; journalTimer: any = null;
  journalErrors: string[] = []; inTx = false;
  constructor(root: string, syncGit = false, localAuthority = false, mode: { sqlitePrimary?: boolean; lightCheckpoint?: boolean } = {}) {
    this.mode = { sqlitePrimary: !!mode.sqlitePrimary, lightCheckpoint: !!mode.lightCheckpoint };
    this.root = resolve(root); this.syncGit = syncGit; mkdirSync(this.root, { recursive: true });
    this.localAuthority = localAuthority;
    if (localAuthority) {
      if (syncGit) throw new Error('choose_one_state_authority');
      const marker = this.root + '/.nas-authority.json';
      if (lstatSync(this.root).isSymbolicLink() || (lstatSync(this.root).mode & 0o077) !== 0
        || !existsSync(marker) || !lstatSync(marker).isFile() || lstatSync(marker).isSymbolicLink()
        || (lstatSync(marker).mode & 0o077) !== 0) throw new Error('private_nas_handover_required');
      const handover = read(marker);
      if (handover.schema_version !== 1 || handover.kind !== 'nas_private_checkpoint' || handover.previous_runner_stopped !== true
        || !/^[a-f0-9]{40}$/.test(handover.source_commit ?? '') || !/^[a-f0-9]{64}$/.test(handover.source_state_sha256 ?? '')
        || !existsSync(this.root + '/durable/state.json')) throw new Error('private_nas_handover_required');
    }
    if (syncGit) {
      const repo = JSON.parse(command(['gh', 'repo', 'view', '--json', 'nameWithOwner,visibility'], this.root));
      if (repo.nameWithOwner !== 'nowscott/EverydayTechNews-data' || repo.visibility !== 'PRIVATE') throw new Error('only_designated_private_state_repository_allowed');
    }
    // 必须在开库前记录是否存在：DatabaseSync 会顺带创建空库，之后再 existsSync 永远为真，
    // 丢失的 SQLite 就会被当成“已有主库”而跳过 state.json 恢复。
    const database = this.root + '/state.sqlite3';
    const existingDatabase = existsSync(database) && lstatSync(database).size > 0;
    this.db = new DatabaseSync(database, { timeout: 30000 });
    this.db.exec(`CREATE TABLE IF NOT EXISTS articles (id TEXT, fingerprint TEXT, data TEXT, PRIMARY KEY(id,fingerprint));
      CREATE TABLE IF NOT EXISTS issues (id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE IF NOT EXISTS jobs (key TEXT PRIMARY KEY, article TEXT, status TEXT, result TEXT, attempts INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, day TEXT, job TEXT, reserved REAL, cost REAL, usage TEXT, status TEXT, seconds REAL);
      CREATE TABLE IF NOT EXISTS responses (call_id INTEGER PRIMARY KEY, data TEXT, validation_error TEXT);
      CREATE TABLE IF NOT EXISTS observations (id TEXT, fingerprint TEXT, observed_at TEXT, feed_hash TEXT);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, data TEXT);`);
    const columns = new Set(this.all('PRAGMA table_info(calls)').map(r => r.name));
    for (const [name, definition] of [['tariff_multiplier', 'REAL DEFAULT 1'], ['execution_mode', "TEXT DEFAULT 'scheduled_window'"], ['http_status', 'INTEGER']]) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE calls ADD COLUMN ${name} ${definition}`);
    }
    this.objects = existsSync(this.root + '/archive-manifests/objects.json') ? read(this.root + '/archive-manifests/objects.json') : {};
    try {
      const state = this.root + '/durable/state.json';
      // durable/sqlite-primary.json 是「这个根目录的 SQLite 已经是主状态」的声明，只在一次成功恢复之后写入。
      // 一旦它存在，state.json 就只是快照：不能用一份比主库更旧的快照回灌，否则快照之后的账本
      // （当日 calls、草稿状态、新抓取的文章）会被静默覆盖。CLI 子命令（status/report 等不带标记的调用）
      // 同样受这条约束，只要主库 mtime 不早于快照就以 SQLite 为准。
      const declared = existsSync(this.root + '/durable/sqlite-primary.json');
      let fast = this.mode.sqlitePrimary && existingDatabase && existsSync(state) && declared;
      if (!fast && !this.mode.sqlitePrimary && declared && existingDatabase && existsSync(state)) {
        fast = statSync(database).mtimeMs >= statSync(state).mtimeMs;
      }
      if (!fast && existsSync(state)) { this.restore(); this.markPrimary(); }
    } catch (error) { this.db.close(); throw error; }
    if (this.mode.sqlitePrimary) this.journalInit();
  }
  get journalPath(): string { return this.root + '/durable/state-journal.jsonl'; }
  get journalMarker(): string { return this.root + '/durable/state-journal.json'; }
  /** 增量日志按字节偏移续写：标记记录已并入 state.json 的字节数，避免多进程各自维护序号互相覆盖。 */
  journalInit(): void {
    this.journalBase = Number((existsSync(this.journalMarker) ? read(this.journalMarker) : null)?.base_bytes ?? 0);
    this.journalTimer = setInterval(() => { try { this.flushJournal(); } catch { /* 定时落盘失败下一轮再试 */ } }, 3000);
    this.journalTimer.unref?.();
  }
  /** 把缓冲的写操作追加进增量日志并 fsync：进程被杀也只丢最近一个 flush 周期。 */
  flushJournal(): void {
    if (!this.journalBuffer.length) return;
    const text = this.journalBuffer.join(''); this.journalBuffer = []; this.journalBytes = 0;
    mkdirSync(this.root + '/durable', { recursive: true });
    const fd = openSync(this.journalPath, 'a', 0o600);
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  }
  journalEnabled(): boolean { return this.mode.sqlitePrimary && !this.inTx; }
  journalRecord(sql: string, args: any[]): void {
    if (!/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql)) return;
    const line = JSON.stringify({ q: sql, a: args.map(value => value === undefined ? null : value) }) + '\n';
    this.journalBuffer.push(line); this.journalBytes += line.length;
    if (this.journalBytes >= 262144) this.flushJournal();
  }
  /** 全量基线刚落盘：先补齐缓冲，再把基线覆盖的字节数写进标记，最后清空日志，保证回放不重复。 */
  journalCommit(): void {
    this.flushJournal();
    const bytes = existsSync(this.journalPath) ? statSync(this.journalPath).size : 0;
    atomic(this.journalMarker, { schema_version: 1, kind: 'state_journal', base_bytes: bytes, at: stamp() });
    const fd = openSync(this.journalPath, 'w', 0o600);
    try { writeFileSync(fd, ''); fsyncSync(fd); } finally { closeSync(fd); }
    // 日志已清空，偏移必须跟着归零，否则下一批写入会被当成“已被基线覆盖”而整段跳过。
    atomic(this.journalMarker, { schema_version: 1, kind: 'state_journal', base_bytes: 0, at: stamp() });
    this.journalBase = 0;
  }
  /** 把基线之后的写操作重放到主库上，让恢复结果追上崩溃前的最后一刻。 */
  journalReplay(): void {
    if (!existsSync(this.journalPath)) return;
    const base = Number((existsSync(this.journalMarker) ? read(this.journalMarker) : null)?.base_bytes ?? 0);
    const raw = readFileSync(this.journalPath);
    const body = (base > 0 && base <= raw.length ? raw.subarray(base) : raw).toString('utf8');
    for (const line of body.split('\n')) {
      if (!line.trim()) continue;
      let entry: Row;
      try { entry = JSON.parse(line); } catch { this.journalErrors.push('journal_line_unreadable'); continue; }
      try { this.db.prepare(String(entry.q)).run(...((entry.a ?? []) as any[])); }
      catch (error) { if (this.journalErrors.length < 20) this.journalErrors.push(String((error as Error).message).slice(0, 120)); }
    }
  }
  all(sql: string, ...args: any[]): Row[] { return this.db.prepare(sql).all(...args) as Row[]; }
  one(sql: string, ...args: any[]): Row | undefined { return this.db.prepare(sql).get(...args) as Row | undefined; }
  run(sql: string, ...args: any[]) {
    const result = this.db.prepare(sql).run(...args);
    if (this.journalEnabled()) this.journalRecord(sql, args);
    return result;
  }
  tx(fn: () => void) { this.inTx = true; this.db.exec('BEGIN'); try { fn(); this.db.exec('COMMIT'); } catch (e) { this.db.exec('ROLLBACK'); throw e; } finally { this.inTx = false; } }
  putBulk(ref: string, payload: Buffer, captured = stamp()) {
    const entry = this.objects[ref];
    if (entry && Date.now() >= Date.parse(entry.expires_at)) return;
    const sha = digest(payload);
    // raw/feeds/ 只是抓取解析缓存，不是刊发证据，允许同一路径被下一次抓取覆盖；
    // 其余对象必须不可变，冲突时报出具体路径，避免只看到一句 evidence_hash_conflict 无从下手。
    const mutable = ref.startsWith('raw/feeds/');
    if (!entry || (mutable && entry.sha256 !== sha)) this.objects[ref] = { sha256: sha, bytes: payload.length, captured_at: captured, expires_at: stamp(new Date(Date.parse(captured) + 90 * 86400000)) };
    else if (sha !== entry.sha256) throw new Error('evidence_hash_conflict:' + ref);
    const path = contained(this.root + '/transient', ref);
    if (existsSync(path) && digest(readFileSync(path)) !== sha) {
      if (!mutable) throw new Error('evidence_integrity_failed:' + ref);
      rmSync(path, { force: true });
    }
    mkdirSync(dirname(path), { recursive: true });
    // 证据文件必须原子落盘：SIGKILL 落在 writeFileSync 中间会把文件截成 0 字节，下一轮恢复直接 evidence_integrity_failed。
    const temp = path + '.tmp-' + process.pid; const fd = openSync(temp, 'w', 0o600);
    try { writeFileSync(fd, payload); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    const dir = openSync(dirname(path), 'r'); try { fsyncSync(dir); } finally { closeSync(dir); }
  }
  shrink(value: any): any {
    if (Array.isArray(value)) return value.map(v => this.shrink(v));
    if (!value || typeof value !== 'object') return value;
    const obj = { ...value };
    if ('text' in obj) {
      const body = Buffer.from(pyjson({ text: obj.text, description_clean: obj.description_clean ?? '' }));
      delete obj.text; delete obj.description_clean;
      const ref = 'bodies/' + digest(body) + '.json';
      if (!obj.evidence_expired_or_missing) { this.putBulk(ref, body, obj.fetched_at); obj._body_ref = ref; }
      delete obj.offline_excerpt;
    }
    delete obj.failed_model_responses;
    for (const field of ['feed_snapshot', 'body_snapshot']) if (field in obj) obj[field] = String(obj[field]).split('/feeds/').at(-1);
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, this.shrink(v)]));
  }
  expand(value: any): any {
    if (Array.isArray(value)) return value.map(v => this.expand(v));
    if (!value || typeof value !== 'object') return value;
    const obj: Row = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.expand(v)]));
    if (obj._body_ref) {
      const ref = obj._body_ref; const path = contained(this.root + '/transient', ref); const entry = this.objects[ref];
      if (entry && existsSync(path) && Date.now() < Date.parse(entry.expires_at)) {
        const raw = readFileSync(path); if (digest(raw) !== entry.sha256) throw new Error('evidence_integrity_failed');
        Object.assign(obj, JSON.parse(raw.toString('utf8'))); delete obj.evidence_expired_or_missing;
      } else { obj.text = ''; obj.description_clean = ''; obj.evidence_expired_or_missing = true; this.missing.push(ref); }
    }
    return obj;
  }
  restore() {
    this.tx(() => {
      for (const table of [...TABLES, 'responses']) this.db.exec('DELETE FROM ' + table);
      const columns = Object.fromEntries(TABLES.map(table => [table, new Set(this.all('PRAGMA table_info(' + table + ')').map(r => r.name))]));
      const seen = new Set<string>(); let version: unknown;
      const parser = new JSONParser({ paths: ['$.schema_version', '$.tables.*', '$.tables.*.*'], keepStack: false });
      parser.onValue = ({ value, key, parent, stack }) => {
        if (stack.length === 1 && key === 'schema_version') { version = value; return; }
        if (stack.length === 2) {
          const table = String(key); if (!TABLES.includes(table)) throw new Error('unknown_state_table');
          if (!Array.isArray(value)) throw new Error('missing_state_table'); seen.add(table); return;
        }
        const table = String(stack[2].key); if (!TABLES.includes(table)) throw new Error('unknown_state_table');
        if (!Array.isArray(parent) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_state_row');
        const row: Row = { ...value }; if (Object.keys(row).some(k => !columns[table].has(k))) throw new Error('unknown_state_column');
        for (const field of ['data', 'article', 'result']) if (row[field]) row[field] = pyjson(this.expand(JSON.parse(row[field])));
        const keys = Object.keys(row); this.run(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map(k => row[k]));
        delete parent[key as number];
      };
      const fd = openSync(this.root + '/durable/state.json', 'r'); const buffer = Buffer.allocUnsafe(256 * 1024);
      try { let size: number; while ((size = readSync(fd, buffer, 0, buffer.length, null)) > 0) parser.write(buffer.subarray(0, size)); if (!parser.isEnded) parser.end(); }
      finally { closeSync(fd); }
      if (version !== 1) throw new Error('unsupported_state_version');
      if (TABLES.some(table => !seen.has(table))) throw new Error('missing_state_table');
      for (const path of files(this.root + '/transient/responses')) {
        const ref = relative(this.root + '/transient', path); const entry = this.objects[ref];
        if (!entry || Date.now() >= Date.parse(entry.expires_at)) continue;
        const raw = readFileSync(path); if (digest(raw) !== entry.sha256) throw new Error('response_integrity_failed');
        const row = JSON.parse(raw.toString()); this.run('INSERT OR REPLACE INTO responses VALUES (?,?,?)', row.call_id, row.data, row.validation_error ?? null);
      }
      // 基线之后落进增量日志的写操作在这里补齐：恢复结果等于「夜间基线 + 当天所有变更」。
      this.journalReplay();
    });
    const health = this.one("SELECT data FROM meta WHERE key='health'"); if (health) atomic(this.root + '/source-health.json', JSON.parse(health.data));
    // Legacy Python drafts enter the same automatic review queue as new drafts.
    // This migration never grants approval or changes the saved draft/evidence.
    if (this.run("UPDATE jobs SET status=CASE WHEN result IS NULL THEN 'queued' ELSE 'pending_ai_review' END WHERE status='pending_human_review'").changes) this.checkpoint();
  }
  markPrimary() {
    atomic(this.root + '/durable/sqlite-primary.json', { schema_version: 1, kind: 'sqlite_primary', at: stamp(), state_bytes: existsSync(this.root + '/durable/state.json') ? lstatSync(this.root + '/durable/state.json').size : 0 });
  }
  checkpoint(force = false) {
    if (this.mode.lightCheckpoint && !force) {
      // SQLite 已是主状态：responses 留在库里，等夜间完整 checkpoint 再落证据，避免每 5 分钟重写全部响应。
      for (const path of files(this.root + '/feeds')) { this.putBulk('raw/feeds/' + relative(this.root + '/feeds', path), readFileSync(path)); unlinkSync(path); }
      atomic(this.root + '/archive-manifests/objects.json', this.objects);
      this.flushJournal();
      return;
    }
    for (const row of this.all('SELECT * FROM responses')) this.putBulk('responses/' + row.call_id + '.json', Buffer.from(pyjson(row)));
    for (const path of files(this.root + '/feeds')) { this.putBulk('raw/feeds/' + relative(this.root + '/feeds', path), readFileSync(path)); unlinkSync(path); }
    const path = this.root + '/durable/state.json'; mkdirSync(dirname(path), { recursive: true });
    const temp = path + '.tmp'; const fd = openSync(temp, 'w', 0o600);
    try {
      let buffer = ''; const append = (text: string) => { buffer += text; if (buffer.length >= 262144) { writeFileSync(fd, buffer); buffer = ''; } };
      append('{"schema_version":1,"tables":{');
      for (const [index, table] of TABLES.entries()) {
        append((index ? ',' : '') + JSON.stringify(table) + ':['); let first = true;
        for (const raw of this.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').iterate() as Iterable<Row>) {
          const row = { ...raw }; for (const field of ['data', 'article', 'result']) if (row[field]) row[field] = pyjson(this.shrink(JSON.parse(row[field])), true);
          append((first ? '' : ',') + JSON.stringify(row)); first = false;
        }
        append(']');
      }
      append('}}\n'); writeFileSync(fd, buffer); fsyncSync(fd);
    } finally { closeSync(fd); }
    atomic(this.root + '/archive-manifests/objects.json', this.objects); renameSync(temp, path);
    const dir = openSync(dirname(path), 'r'); try { fsyncSync(dir); } finally { closeSync(dir); }
    this.markPrimary();
    // 基线已包含当前全部内容：滚动清空增量日志，让当天的日志从零开始，体量始终只有一个白天。
    this.journalCommit();
    if (this.syncGit) this.push();
  }
  push() {
    const paths = ['durable', 'archive-manifests', 'issues', 'deliveries', 'trial.json', 'test-delivery-config.json', 'status.json', 'trial-report.json'].filter(p => existsSync(this.root + '/' + p));
    command(['git', 'add', '--', ...paths], this.root);
    const changed = command(['git', 'diff', '--cached', '--name-only'], this.root);
    if (changed.trim()) command(['git', 'commit', '-m', 'Persist internal TS newsletter state'], this.root);
    command(['git', 'push', 'origin', 'HEAD:main'], this.root);
  }
  // 正文/响应缓存按「保留天数 + 未登记为证据」回收：证据受 objects.json 90 天保护，其余只留 30 天。
  pruneTransient(keepDays = 30): { files: number; bytes: number; keep_days: number; expired_feeds: number } {
    const cutoff = Date.now() - keepDays * 86400000;
    const referenced = new Set(Object.keys(this.objects));
    let files = 0, bytes = 0, expiredFeeds = 0;
    for (const path of listFiles(this.root + '/transient/raw')) {
      const ref = relative(this.root + '/transient', path);
      const stat = lstatSync(path);
      // 原始 RSS/网页抓取只是解析缓存，不是最终刊正文；即使被清单登记，也按同一保留期回收并标记过期。
      if (ref.startsWith('raw/feeds/')) {
        if (stat.mtimeMs > cutoff) continue;
        bytes += stat.size; files += 1; unlinkSync(path);
        const entry = this.objects[ref];
        if (entry && entry.status !== 'expired') { entry.status = 'expired'; expiredFeeds += 1; }
        continue;
      }
      if (referenced.has(ref)) continue;
      if (stat.mtimeMs > cutoff) continue;
      bytes += stat.size; files += 1; unlinkSync(path);
    }
    if (expiredFeeds) atomic(this.root + '/archive-manifests/objects.json', this.objects);
    return { files, bytes, keep_days: keepDays, expired_feeds: expiredFeeds };
  }
  expire() {
    for (const [ref, entry] of Object.entries(this.objects) as [string, Row][]) if (Date.now() >= Date.parse(entry.expires_at)) {
      rmSync(contained(this.root + '/transient', ref), { force: true }); entry.status = 'expired';
    }
    atomic(this.root + '/archive-manifests/objects.json', this.objects);
  }
  archive(captureDay?: string): string {
    for (const directory of ['reviews', 'drafts']) for (const path of files(this.root + '/transient/' + directory)) this.putBulk(relative(this.root + '/transient', path), readFileSync(path));
    this.checkpoint(); this.expire();
    const path = this.root + '/.cache/evidence.tar.gz'; mkdirSync(dirname(path), { recursive: true });
    const paths = Object.entries(this.objects).filter(([ref, entry]: [string, any]) => entry.status !== 'expired' && existsSync(contained(this.root + '/transient', ref))
      && (!captureDay || day(new Date(entry.captured_at)) === captureDay)).map(([ref]) => 'transient/' + ref);
    mkdirSync(this.root + '/transient', { recursive: true });
    if (paths.length) tar.c({ file: path, cwd: this.root, sync: true, gzip: true, portable: true }, paths);
    else { const empty = this.root + '/.cache/empty'; mkdirSync(empty + '/transient', { recursive: true }); tar.c({ file: path, cwd: empty, sync: true, gzip: true, portable: true }, ['transient']); }
    // NAS 上没有 GitHub Artifact 通道，正文证据过期后无处可寻；本地按日留一份，保留 400 天覆盖一年审计。
    if (process.env.GITHUB_ACTIONS !== 'true' && process.env.ETN_LOCAL_ARCHIVE !== '0') {
      const dir = this.root + '/evidence-archive'; mkdirSync(dir, { recursive: true, mode: 0o700 });
      copyFileSync(path, dir + '/evidence-' + day() + '.tar.gz');
      const names = readdirSync(dir).filter(name => /^evidence-\d{4}-\d{2}-\d{2}\.tar\.gz$/.test(name)).sort();
      for (const old of names.slice(0, Math.max(0, names.length - 400))) unlinkSync(dir + '/' + old);
    }
    return path;
  }
}

export function extractEvidence(root: string, archive: string) {
  let bytes = 0;
  tar.x({ file: archive, cwd: root, sync: true, strict: true, preservePaths: false,
    filter: (path, entry) => {
      if (path.startsWith('/') || path.includes('\\') || path.split('/').includes('..') || !path.startsWith('transient/')
        || !('type' in entry) || !['File', 'Directory'].includes(entry.type)) throw new Error('unsafe_archive_entry');
      bytes += entry.size; if (bytes > 1024 * 1024 * 1024) throw new Error('oversized_archive');
      const target = contained(root, path); let current = root;
      for (const piece of relative(root, target).split('/')) { current += '/' + piece; if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error('archive_symlink'); }
      return true;
    } });
}
export function restoreArtifacts(root: string) {
  const pointer = root + '/archive-manifests/latest.json'; if (!existsSync(pointer)) return;
  const latest = read(pointer); const buckets = latest.kind === 'daily_buckets' ? Object.entries(read(root + '/archive-manifests/days.json')) : [[null, latest]];
  for (const [capture, data] of buckets as [string | null, Row][]) {
    if (capture && Date.now() >= Date.parse(capture + 'T00:00:00+08:00') + 91 * 86400000) continue;
    if (data.kind !== 'migration_release' && Date.now() >= Date.parse(data.at) + 90 * 86400000) continue;
    const cache = root + '/.cache/download'; rmSync(cache, { recursive: true, force: true }); mkdirSync(cache, { recursive: true });
    if (data.kind === 'migration_release') {
      if (!data.release_tag.startsWith('premium-migration-')) throw new Error('invalid_migration_tag');
      command(['gh', 'release', 'download', data.release_tag, '--repo', process.env.GITHUB_REPOSITORY!, '--pattern', 'evidence.tar.gz', '--dir', cache]);
    } else command(['gh', 'run', 'download', String(data.run_id), '--repo', process.env.GITHUB_REPOSITORY!, '--name', data.artifact_name, '--dir', cache]);
    extractEvidence(root, cache + '/evidence.tar.gz'); rmSync(cache, { recursive: true, force: true });
  }
}
export function acknowledgeArtifact(store: Store, uploadedName?: string) {
  const root = store.root; const today = day(); const days = existsSync(root + '/archive-manifests/days.json') ? read(root + '/archive-manifests/days.json') : {};
  const pointer = root + '/archive-manifests/latest.json'; const previous = existsSync(pointer) ? read(pointer) : {};
  const name = uploadedName ?? `pool-evidence-${today}-${process.env.GITHUB_RUN_ID}`;
  days[today] = { run_id: process.env.GITHUB_RUN_ID, artifact_name: name, at: stamp() };
  atomic(root + '/archive-manifests/days.json', days); atomic(pointer, { kind: 'daily_buckets', retention_days: 90, at: stamp() }); store.checkpoint();
  const repo = process.env.GITHUB_REPOSITORY!;
  if (previous.kind === 'migration_release') {
    if (!previous.release_tag.startsWith('premium-migration-')) throw new Error('invalid_migration_tag');
    command(['gh', 'release', 'delete', previous.release_tag, '--repo', repo, '--yes', '--cleanup-tag']);
  }
  const retained = new Set(Object.entries(days).filter(([date]) => Date.now() < Date.parse(date + 'T00:00:00+08:00') + 91 * 86400000).map(([, entry]: [string, any]) => entry.artifact_name));
  const lines = command(['gh', 'api', '--paginate', `repos/${repo}/actions/artifacts`, '--jq', '.artifacts[] | [.id,.name,.size_in_bytes] | @tsv']);
  let bytes = 0; let count = 0;
  for (const line of lines.trim().split('\n').filter(Boolean)) {
    const [id, artifact, size] = line.split('\t'); if (!artifact.startsWith('pool-evidence-')) continue;
    if (!retained.has(artifact)) command(['gh', 'api', '--method', 'DELETE', `repos/${repo}/actions/artifacts/${id}`]); else { bytes += Number(size); count++; }
  }
  store.run('INSERT OR REPLACE INTO meta VALUES (?,?)', 'artifact_storage', pyjson({ at: stamp(), bytes, count, quota_or_bill: 'not_verified' })); store.checkpoint();
}
