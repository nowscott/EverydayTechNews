import { Store } from './store.ts';
import { pyjson, stamp, day, policy, atomic, type Row } from './core.ts';
import { existsSync, readFileSync } from 'node:fs';
import { editionInput, editionReviewKey, validateEditionReview, auditMembers, EDITION_REVIEW_VERSION } from './edition-quality.ts';
import { paidRequest, type PaidDependencies } from './model.ts';
import { limitDomains } from './editorial-policy.ts';
import { preferences } from './ranking.ts';

export function editionExclusions(store: Store, records: Row[], deadline: string, rejected: Row[] = []): Row[] {
  const row = store.one('SELECT data FROM meta WHERE key=?', 'edition_exclusions:' + day(new Date(deadline)));
  const exclusions: Row[] = row ? JSON.parse(row.data) : [];
  return records.filter(r => {
    const member = auditMembers([r])[0];
    const finding = exclusions.find(e => e.id === member.id && e.fingerprint === member.fingerprint && e.draft_hash === member.draft_hash && e.input_hash === member.input_hash);
    if (finding) rejected.push({ id: member.id, reason: 'edition_' + finding.finding.reason, finding: finding.finding, review_key: finding.key });
    return !finding;
  });
}
export function checkedEdition(store: Store, records: Row[], deadline: string, rejected: Row[] = []): Row[] {
  // A previously audited superset is valid for a subset (e.g. articles expire before delivery).
  // Never mix individually approved articles from different whole-edition reviews.
  const snapshot = store.one("SELECT data FROM meta WHERE key='edition_review'");
  if (!snapshot) { rejected.push(...records.map(r => ({ id: r.article.id, reason: 'edition_review_not_ready' }))); return []; }
  const audit = JSON.parse(snapshot.data);
  if (audit.day !== day(new Date(deadline))) return [];
  const p = policy();
  const job = store.one('SELECT article,result FROM jobs WHERE key=?', audit.key);
  if (!job?.result) return [];
  const input = JSON.parse(job.article).edition_input; const result = JSON.parse(job.result);
  if (audit.key !== editionReviewKey(input, p) || !Number.isFinite(Date.parse(result.generated_at)) || Date.parse(result.generated_at) > Date.parse(deadline)) return [];
  try { validateEditionReview(result, input); } catch { return []; }
  const members = auditMembers(records); const excluded = new Map(result.exclusions.map((e: Row) => [e.id, e]));
  const accepted: Row[] = [];
  for (const r of records) {
    const m = members.find(m => m.id === r.article.id)!;
    const bound = audit.members.some((old: Row) => old.id === m.id && old.fingerprint === m.fingerprint && old.draft_hash === m.draft_hash && old.input_hash === m.input_hash);
    const finding = excluded.get(m.id) as Row | undefined;
    if (!bound || finding) rejected.push({ id: m.id, reason: !bound ? 'edition_review_not_ready' : 'edition_' + finding!.reason, ...(finding ? { finding } : {}), review_key: audit.key });
    else accepted.push(r);
  }
  return limitDomains(accepted, rejected);
}
/** 单次整期审稿尝试：同一份输入最多重试 attempts 次，返回这次审计的结论。 */
async function auditEditionPool(store: Store, pool: Row[], p: Row, deadline: string, permit: Row | undefined, deps: PaidDependencies, attempts: number): Promise<Row> {
  const input = editionInput(pool); const key = editionReviewKey(input, p);
  const a = { id: key, title: '整期科技新闻一致性验收', url: 'https://example.invalid/edition/' + key, task_kind: 'edition_review',
    output_schema: EDITION_REVIEW_VERSION, content_status: 'usable_excerpt', text: pyjson(input), content_fingerprint: key,
    source_name: '冻结前整期检查', published_at: stamp(), edition_input: input };
  store.run('INSERT OR IGNORE INTO jobs(key,article,status) VALUES (?,?,?)', key, pyjson(a), 'queued');
  const before = store.one('SELECT COUNT(*) n FROM calls')!.n;
  let blocked: string | null = null;
  for (;;) {
    const job = store.one('SELECT * FROM jobs WHERE key=?', key)!;
    if (job.status === 'failed_validation_review' && job.attempts < attempts
      && !store.one('SELECT id FROM calls WHERE job=? AND cost IS NULL', key)) store.run("UPDATE jobs SET status='queued' WHERE key=?", key);
    blocked = await paidRequest(store, key, a, p, permit, deps);
    const current = store.one('SELECT status,attempts FROM jobs WHERE key=?', key)!;
    if (blocked || current.status !== 'failed_validation_review' || current.attempts >= attempts) break;
  }
  const saved = store.one('SELECT result FROM jobs WHERE key=?', key);
  if (saved?.result) {
    const result = JSON.parse(saved.result); validateEditionReview(result, input);
    if (Date.parse(result.generated_at) <= Date.parse(deadline)) {
      const exclusionKey = 'edition_exclusions:' + day(new Date(deadline));
      const old = store.one('SELECT data FROM meta WHERE key=?', exclusionKey);
      const findings = result.exclusions.map((finding: Row) => ({ ...auditMembers(pool).find(m => m.id === finding.id), finding, key }));
      store.run('INSERT OR REPLACE INTO meta VALUES (?,?)', exclusionKey, pyjson([...(old ? JSON.parse(old.data) : []), ...findings]));
      store.run('INSERT OR REPLACE INTO meta VALUES (?,?)', 'edition_review', pyjson({ key, day: day(new Date(deadline)), version: EDITION_REVIEW_VERSION, members: auditMembers(pool), policy: pyjson(p) }));
      store.run("UPDATE jobs SET status='edition_reviewed' WHERE key=?", key); store.checkpoint();
    }
  }
  return { status: saved?.result ? 'edition_reviewed' : blocked ?? 'edition_review_pending', key,
    calls: store.one('SELECT COUNT(*) n FROM calls')!.n - before };
}

/** 记一份落盘诊断，审稿连续失败时第二天不必再从 responses 里刨根因。 */
function recordEditionAuditFailure(store: Store, pool: number, ladder: Row[]) {
  const path = store.root + '/durable/edition-review-failures.json';
  const previous: Row[] = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  const entries = previous.slice(-59);
  entries.push({ at: stamp(), day: day(), pool, ladder, errors: ladder.map(rung => {
    const call = store.one("SELECT id FROM calls WHERE job=? ORDER BY id DESC LIMIT 1", rung.key);
    const row = call ? store.one('SELECT validation_error FROM responses WHERE call_id=?', call.id) : null;
    return { size: rung.size, status: rung.status, validation_error: row?.validation_error ?? null };
  }) });
  atomic(path, entries);
}
/** 全量池通不过时按覆盖大小降级重审；任一级过审即止，只让过审子集入刊，绝不因一次 oversized 审计整天判 0。 */
export async function reviewEdition(store: Store, records: Row[], p: Row, deadline: string, permit?: Row, deps: PaidDependencies = {}): Promise<Row> {
  const minimum = Number(preferences().edition_minimum);
  const full = records.slice(0, 40);
  if (full.length < minimum) return { status: 'edition_pool_insufficient', calls: 0 };
  const sizes = [...new Set([full.length, Math.max(minimum, 20), minimum])].filter(n => n >= minimum && n <= full.length).sort((a, b) => b - a);
  let calls = 0; const ladder: Row[] = [];
  for (const [index, size] of sizes.entries()) {
    const outcome = await auditEditionPool(store, full.slice(0, size), p, deadline, permit, deps, index === 0 ? Math.min(3, p.max_attempts) : 1);
    calls += outcome.calls; ladder.push({ size, status: outcome.status, key: outcome.key });
    if (outcome.status === 'edition_reviewed') return { ...outcome, calls, audit_ladder: ladder };
    // 只有「已知费用、单纯覆盖不全」才值得换小池再试；未知费用、预算、窗口等阻塞状态一律不再发请求。
    if (outcome.status !== 'edition_review_pending') return { ...outcome, calls, audit_ladder: ladder };
    if (store.one('SELECT id FROM calls WHERE job=? AND cost IS NULL', outcome.key)) break;
  }
  recordEditionAuditFailure(store, full.length, ladder);
  return { status: 'edition_review_pending', calls, audit_ladder: ladder };
}
