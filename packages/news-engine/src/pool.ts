import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { Store, files } from './store.ts';
import { atomic, read, pyjson, digest, policy, trial, active, stamp, day, localParts, at, generationDeadline, trialDeadline, RECIPIENT, readingLength, LONG_READ_MINIMUM, type Row } from './core.ts';
import { preferences, VERSION } from './ranking.ts';
import { duplicate, select, editionOrder } from './editor.ts';
import { pricingDeadline, cacheKey, paidRequest, validate, inspectRules, gate, type PaidDependencies } from './model.ts';
import { fetchSource, mapLimit, SOURCES } from './sources.ts';
import { contentAdmission } from './content-admission.ts';
import { limitDomains, analyzeDomain, titleExclusion, articleExclusion, publisherCapacityReached } from './editorial-policy.ts';
import { ACTIVE_SOURCES } from './constants.ts';
import { reviewDraft, reviewSampleDraft, prepareRevision } from './review.ts';
import { isApproved, reviewKey } from './quality.ts';
import { freezeIssue, sendOnce, type DeliveryDeps } from './mail.ts';

/** 这些状态是全局阻断：预算、凭据、价格规则、许可到期。单篇问题（正文不足、待审核、退避）不属于此类。 */
export const GLOBAL_BLOCKS = ['budget_exhausted', 'billing_period_changed', 'missing_api_key', 'official_rules_unconfirmed', 'rules_expired_or_future', 'test_permit_expired', 'trial_expired'];

export function rows(store: Store, cutoff = stamp()): Row[] {
  const last = new Map(store.all('SELECT id,fingerprint,MAX(observed_at) observed FROM observations WHERE observed_at<=? GROUP BY id,fingerprint', cutoff).map(r => [r.id + '\0' + r.fingerprint, r.observed]));
  return store.all('SELECT data FROM articles').map(r => { const a = JSON.parse(r.data); a._last_observed_at = last.get(a.id + '\0' + a.content_fingerprint) ?? a.fetched_at; return a; });
}
export function candidates(store: Store, cutoff: string, target = Number.MAX_SAFE_INTEGER, floor?: string, minimum?: number): [Row[], Row[]] {
  const prior = files(store.root + '/deliveries').map(read).filter(r => r.status === 'smtp_accepted').flatMap(r => {
    const path = store.root + '/issues/' + r.issue + '/edition.json';
    if (!existsSync(path)) return [];
    const edition = read(path);
    // Diagnostics consume no articles. Previous-day samples may seed the next trial issue.
    if (edition.kind === 'diagnostic') return [];
    if (preferences().reuse_previous_day_samples && r.issue.startsWith('sample-') && edition.collection_cutoff
      && day(new Date(edition.collection_cutoff)) < day(new Date(cutoff))) return [];
    return edition.articles;
  });
  const articles: Row[] = []; const reasons: Row[] = []; const observed = rows(store, cutoff);
  for (const source of observed) {
    const a = { ...source };
    const exclusion = articleExclusion(a);
    if (exclusion) { reasons.push({ id: a.id, content_fingerprint:a.content_fingerprint, title: a.title, ...exclusion }); continue; }
    let reason: string | null = null;
    if (['electrek_tesla', 'teslanorth_tesla'].includes(a.source) && a.content_origin !== 'media_article_html') reason = 'media_article_body_unverified';
    else if (floor && Date.parse(a.published_at) < Date.parse(floor) && a.column !== 'hn_pick') reason = 'expires_before_next_edition';
    else if (a.evidence_expired_or_missing) reason = 'evidence_expired_or_missing';
    else if (!a.original_article_published_at && ['hn_submission', 'atom_update_not_publication', 'discovery_time_not_publication'].includes(a.published_time_kind)) reason = 'article_publication_unconfirmed';
    if (reason) { reasons.push({ id: a.id, content_fingerprint:a.content_fingerprint, reason }); continue; }
    const matches = prior.filter(x => duplicate(a, x));
    if (matches.some(x => a.content_fingerprint === x.content_fingerprint)) { reasons.push({ id: a.id, content_fingerprint:a.content_fingerprint, reason: 'already_sent_unchanged' }); continue; }
    if (matches.length) { a.prior_versions = matches.map(x => ({ url: x.url, fingerprint: x.content_fingerprint })); a.prior_evidence = matches.map(x => observed.find(old => old.content_fingerprint === x.content_fingerprint)).filter(x => x && x.text && !x.evidence_expired_or_missing); a.update_review_required = true; }
    a.output_schema = 'dual-2';
    // 已有未过审草稿的文章必须继续留在候选池：它等待的是逐条审核，不是被过滤掉。
    articles.push(a);
  }
  const [chosen, rejected] = select(articles, cutoff, false, target, minimum, ['hn_pick']); const approved: Row[] = [];
  // 「HN 精选」一天最多一篇，多出来的候选退回池子留给下一期，不占正刊名额。
  // 质量：分数要高于正刊门槛；去重：同一链接永不复用，同一站点 14 天内不再出现。
  const usedPicks = (() => { try { return (read(store.root + '/durable/hn-picks.json').picks ?? []) as Row[]; } catch { return [] as Row[]; } })();
  const hostOf = (a: Row) => String(a.publisher_host ?? (() => { try { return new URL(a.url).hostname; } catch { return ''; } })());
  const replayed = (a: Row) => usedPicks.some(p => p.url === a.url || (p.host === hostOf(a) && Date.now() - Date.parse(p.date) < 14 * 86400000));
  const fresh = chosen.filter(a => a.column === 'hn_pick')
    .filter(a => {
      // 专栏是长文专栏：正文不足长文门槛的短记、产品页一律不选，宁可当天空缺。
      if (readingLength(a.text) < LONG_READ_MINIMUM) { rejected.push({ id: a.id, content_fingerprint: a.content_fingerprint, title: a.title, reason: 'column_long_read_required' }); return false; }
      if (replayed(a)) { rejected.push({ id: a.id, content_fingerprint: a.content_fingerprint, title: a.title, reason: 'column_repeat' }); return false; } return true; })
    .sort((x, y) => Number(y.community_score ?? 0) - Number(x.community_score ?? 0));
  const picks = fresh;
  for (const extra of picks.slice(1)) rejected.push({ id: extra.id, content_fingerprint: extra.content_fingerprint, title: extra.title, reason: 'column_capacity' });
  const picked = picks.length ? new Set([picks[0].id]) : new Set<string>();
  for (const a of chosen) { if (a.column === 'hn_pick' && !picked.has(a.id)) continue;
    if (a.update_review_required) {
      if (!a.prior_evidence?.length) {
        rejected.push({ id: a.id, content_fingerprint:a.content_fingerprint, reason: 'update_prior_evidence_missing' }); continue;
      }
    }
    a.domain_analysis = analyzeDomain(a); a.domain = a.domain_analysis.primary;
    approved.push(a);
  }
  return [approved, [...reasons, ...rejected]];
}
export function writingWindow(now = new Date()): [string, string] {
  return [stamp(now), stamp(new Date(now.getTime() - 86400000))];
}
export function writingOrder(articles: Row[]): Row[] {
  const first = limitDomains(articles); const selected = new Set(first.map(a => a.id + '\0' + a.content_fingerprint));
  return [...first, ...articles.filter(a => !selected.has(a.id + '\0' + a.content_fingerprint))];
}
export function attemptedVersions(store: Store, date = day()): Set<string> {
  return new Set(store.all('SELECT DISTINCT c.job,j.article FROM calls c LEFT JOIN jobs j ON j.key=c.job WHERE c.day=?', date)
    .filter(r => !r.article || ['dual-1', 'dual-2'].includes(JSON.parse(r.article).output_schema)).map(r => r.job));
}
function queue(store: Store, articles: Row[], p: Row) {
  for (const a of articles) { a.job_key = cacheKey(a, p); a.queued_at ??= stamp(); a.generation_policy ??= { ...p };
    const current = store.one('SELECT result FROM jobs WHERE key=?', a.job_key);
    store.run('INSERT OR IGNORE INTO jobs(key,article,status) VALUES (?,?,?)', a.job_key, pyjson(a), 'queued');
    if (!current) {
      const old = store.all('SELECT * FROM jobs WHERE result IS NOT NULL').find(j => {
        const prior = JSON.parse(j.article); const g = JSON.parse(j.result);
        return prior.task_kind !== 'review' && prior.output_schema === a.output_schema && prior.url === a.url && prior.title === a.title
          && prior.published_at === a.published_at && prior.content_fingerprint === a.content_fingerprint
          && g.generation_metadata?.model === p.model && g.generation_metadata?.model_version === p.model_version;
      });
      if (old) store.run("UPDATE jobs SET result=?,status='pending_ai_review',attempts=? WHERE key=?", old.result, old.attempts, a.job_key);
    } }
}
export function assess(store: Store, now = new Date()) {
  const config = preferences(); const p = policy(); const [cutoff, floor] = writingWindow(now);
  const [selected, rejected] = candidates(store, cutoff, Number.MAX_SAFE_INTEGER, floor); queue(store, selected, p);
  const excluded: Row = {}; for (const r of rejected) excluded[r.reason] = (excluded[r.reason] ?? 0) + 1;
  const report = { at: stamp(now), ranking_version: VERSION, config, selected: selected.map(a => ({ id: a.id, fingerprint: a.content_fingerprint, title: a.title, domain: a.domain, domain_analysis: a.domain_analysis, ranking: a.ranking })),
    rejections: rejected, funnel: { total_versions: rows(store).length, selected: selected.length, excluded } };
  // Sort after legacy timestamped reports so the dashboard reads this day's latest snapshot.
  atomic(store.root + '/durable/assessments/' + day(now).replaceAll('-', '') + '235959999999.json', report); store.checkpoint(); return report;
}
export async function collect(store: Store, workers = 4, fetcher: typeof fetch = fetch, waits: { all: number; partial: number } = { all: 20000, partial: 5000 }) {
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) throw new Error('collection_workers_must_be_1_to_4');
  const start = performance.now(); const cpu = process.cpuUsage();
  const previous = store.one("SELECT data FROM meta WHERE key='health'");
  const oldHealth: Row[] = previous ? JSON.parse(previous.data).sources ?? [] : [];
  const fetchRound = () => mapLimit(ACTIVE_SOURCES, workers, async (source): Promise<{ rows: Row[]; health: Row }> => {
    const old = oldHealth.find(r => r.source === source);
    const attempted = Date.parse(old?.last_attempt_at ?? '');
    if (old?.http_status === 429 && Number.isFinite(attempted) && Date.now() < attempted + 3600000) {
      return { rows: [] as Row[], health: { ...old, skipped: true, cooldown_until: stamp(new Date(attempted + 3600000)), seconds: 0 } };
    }
    const result = await fetchSource(source, store.root, fetcher);
    return { ...result, health: { ...result.health, last_attempt_at: stamp() } };
  });
  let results = await fetchRound();
  // 失败重抓一次：整轮全失败多半是开机后网络/代理还没起来（等 20 秒），部分失败是上游抖动（等 5 秒）。
  // 03:00 那种「14 个源在 5 秒内一起超时、下一轮又全好」的网络抖动，靠这一次重抓就能补回来。
  let retried = false;
  // 冷却中的源（429 等）不重抓，否则等于绕过了限流退避。
  const failed = results.filter(r => !r.health.ok && !r.health.skipped).map(r => String(r.health.source));
  if (failed.length) {
    retried = true;
    const total = results.length;
    await new Promise(resolve => setTimeout(resolve, failed.length === total ? waits.all : waits.partial));
    const again = await mapLimit(failed, Math.min(workers, 2), async (source): Promise<{ rows: Row[]; health: Row }> => {
      const result = await fetchSource(source, store.root, fetcher);
      return { ...result, health: { ...result.health, last_attempt_at: stamp(), attempt: 2 } };
    });
    const bySource = new Map(again.map(r => [String(r.health.source), r]));
    results = results.map(r => bySource.get(String(r.health.source)) ?? r);
  }
  store.tx(() => {
    for (const result of results) for (const a of result.rows) {
      store.run('INSERT INTO observations VALUES (?,?,?,?)', a.id, a.content_fingerprint, a.source_observed_at, a.feed_sha256);
      store.run('INSERT OR IGNORE INTO articles VALUES (?,?,?)', a.id, digest(pyjson([a.content_fingerprint, a.title, a.published_at])), pyjson(a));
    }
  });
  const used = process.cpuUsage(cpu); const health = { at: stamp(), sources: results.map(r => r.health), retried,
    performance: { collection_workers: workers, wall_seconds: (performance.now() - start) / 1000, cpu_seconds: (used.user + used.system) / 1e6, source_seconds_sum: results.reduce((n, r) => n + r.health.seconds, 0) },
    coverage_gaps: [{ source: 'spacex', status: 'no_verified_accessible_official_feed', note: 'Official updates page blocked; NASA is partial coverage only' }], engine: 'typescript' };
  store.run('INSERT OR REPLACE INTO meta VALUES (?,?)', 'health', pyjson(health)); atomic(store.root + '/source-health.json', health);
  // 自检要区分「一次抖动」和「持续抓不到」：只留最近 8 轮的成功/失败计数。
  const historyPath = store.root + '/durable/source-health-history.json';
  const prior: Row[] = existsSync(historyPath) ? read(historyPath).snapshots ?? [] : [];
  // 只记计数会让事后排查卡住（03:00 那轮为什么掉了 14 个源就无从对证），顺手记下失败源和原因。
  const failures = health.sources.filter((s: Row) => !s.ok).map((s: Row) => ({ source: s.source, error: s.error ?? null, http_status: s.http_status ?? null, seconds: Math.round(Number(s.seconds ?? 0) * 100) / 100 }));
  atomic(historyPath, { schema_version: 2, snapshots: [...prior, { at: health.at, total: health.sources.length, ok: health.sources.filter((s: Row) => s.ok).length, retried, failures }].slice(-8) });
  store.checkpoint(); assess(store); return health;
}
export async function enrich(store: Store): Promise<Row> {
  const config = trial(store.root); if (!active(config) || !config.model_enabled) return { status: 'trial_or_model_disabled_or_expired', calls: 0 };
  const p = policy(); p.daily_budget_cny = Math.min(p.daily_budget_cny, config.daily_budget_cny);
  const blockedByTime = gate(p, new Date(), true, undefined, trialDeadline(config));
  if (blockedByTime) return { status: blockedByTime, calls: 0 };
  const deadline = generationDeadline(); // 23:00 夜间写稿时，截止是次日 06:15；03:00 之后写下的稿子仍算这一期。
  const [cutoff, floor] = writingWindow(); const [candidatesForWriting] = candidates(store, cutoff, Number.MAX_SAFE_INTEGER, floor); const eligible = writingOrder(candidatesForWriting);
  const completed = recordsReady(store, eligible, deadline, [], false);
  const target = Number(preferences().candidate_target);
  const clock = localParts(new Date());
  // 23:00–04:00 写稿；04:00 之后停止新写稿，只做审稿与终稿修正，确保 06:15 前把已写好的稿子审完。
  const writingOpen = clock.hour >= 23 || clock.hour < 4;
  const reviewBatch = clock.hour >= 4 && clock.hour < 7 ? Math.max(10, Number(preferences().batch_size)) : Number(preferences().batch_size);
  const writeBatch = Math.max(1, Number(preferences().night_batch_size ?? 6));
  const ready = recordsReady(store, eligible, deadline, []);
  // 待审核 = 已有草稿但尚未通过审核的候选；可出刊 = 已通过审核且受栏目/来源配额约束的条数。零调用时也能说明卡在哪。
  const counts = () => ({ pending_review: eligible.filter(a => {
    const job = store.one('SELECT result FROM jobs WHERE key=?', cacheKey(a, p)); if (!job?.result) return false;
    try { return !isApproved(a, JSON.parse(job.result as string), p, deadline); } catch { return false; }
  }).length, publishable: recordsReady(store, eligible, deadline, []).length });
  if (completed.length >= target && ready.length >= Number(preferences().edition_maximum)) return { status: 'ready_pool_sufficient', candidates_ready: completed.length, ready: ready.length, calls: 0, ...counts() };
  let reviewCalls = 0;
  for (const a of eligible) {
    if (publisherCapacityReached(a, recordsReady(store, eligible, deadline, [], false), 3)) continue;
    const job = store.one('SELECT * FROM jobs WHERE key=?', cacheKey(a, p));
    if (!job?.result) continue;
    if (isApproved(a, JSON.parse(job.result), p, deadline)) continue;
    const before = store.one('SELECT COUNT(*) n FROM calls')!.n;
    const outcome = await reviewDraft(store, job, a, p);
    reviewCalls += store.one('SELECT COUNT(*) n FROM calls')!.n - before;
    if (outcome === 'ai_rejected') prepareRevision(store, store.one('SELECT * FROM jobs WHERE key=?', job.key)!, p);
    if (reviewCalls >= reviewBatch) return { status: 'review_batch', calls: reviewCalls, ...counts() };
    if (['budget_exhausted', 'official_rules_unconfirmed', 'missing_api_key'].includes(outcome)) return { status: outcome, calls: reviewCalls, ...counts() };
  }
  const attempted = attemptedVersions(store); let invoked = reviewCalls; const statuses: Row[] = [];
  // 04:00 之后是审稿与终稿修正窗口：不再新写稿，只把已写的稿子审完。
  if (!writingOpen) { store.checkpoint(); return { status: 'review_only_after_04', calls: reviewCalls, ...counts() }; }
  let written = 0;
  const queued = new Map(store.all('SELECT * FROM jobs WHERE result IS NULL').map(job => [job.key, job]));
  const jobs = eligible.map(a => queued.get(cacheKey(a, p))).filter((job): job is Row => !!job);
  for (const job of jobs) {
    if (written >= writeBatch) break;
    if (!attempted.has(job.key) && attempted.size >= Number(preferences().new_versions_per_day)) continue;
    const candidate = eligible.find(a => cacheKey(a, p) === job.key)!; const a: Row = { ...candidate, revision_feedback: JSON.parse(job.article).revision_feedback };
    const admission = contentAdmission(a);
    if (admission) { statuses.push({ job: job.key, status: admission }); continue; }
    const completed = recordsReady(store, eligible, deadline, [], false);
    if (publisherCapacityReached(a, completed, 3)) continue;
    if (publisherDraftCapacityReached(store, a, eligible, deadline)) continue;
    if (completed.filter(r => r.article.domain === analyzeDomain(a).primary).length >= Number((preferences().domain_policy as Row).maximum_per_domain) * 3) continue;
    const before = store.one('SELECT COUNT(*) n FROM calls')!.n;
    const blocked = await paidRequest(store, job.key, a, p); const added = store.one('SELECT COUNT(*) n FROM calls')!.n - before;
    invoked += added; written += added; if (added) attempted.add(job.key); statuses.push({ job: job.key, status: blocked ?? store.one('SELECT status FROM jobs WHERE key=?', job.key)!.status });
    if (blocked && ['budget_exhausted', 'missing_api_key', 'official_rules_unconfirmed', 'rules_expired_or_future', 'test_permit_expired', 'trial_expired'].includes(blocked)) break;
  }
  store.checkpoint(); return { status: 'processed_or_pending', calls: invoked, jobs: statuses, ...counts() };
}
export function status(store: Store) {
  const ledger = store.all('SELECT day,COUNT(*) calls,SUM(cost) estimated_cny,SUM(CASE WHEN cost IS NULL THEN reserved ELSE 0 END) unknown_reserved_cny FROM calls GROUP BY day');
  for (const item of ledger) {
    const usages = store.all('SELECT usage FROM calls WHERE day=? AND usage IS NOT NULL', item.day).map(r => JSON.parse(r.usage));
    item.actual_api_tokens = Object.fromEntries(['prompt_tokens', 'completion_tokens', 'prompt_cache_hit_tokens'].map(k => [k, usages.reduce((n, u) => n + (u[k] ?? 0), 0)])); item.calls_with_usage = usages.length;
  }
  const health = store.one("SELECT data FROM meta WHERE key='health'"); const storage = store.one("SELECT data FROM meta WHERE key='artifact_storage'");
  const report = { at: stamp(), engine: 'typescript', jobs: store.all('SELECT status,COUNT(*) count FROM jobs GROUP BY status'), calls: ledger,
    missing_or_expired_evidence: new Set(store.missing).size, cost_is_estimate: true, sources: health ? JSON.parse(health.data) : null,
    archive_bytes: Object.values(store.objects).filter((v: any) => v.status !== 'expired').reduce((n: number, v: any) => n + v.bytes, 0),
    actual_artifact_storage: storage ? JSON.parse(storage.data) : null, storage_quota: 'Check private Actions billing; storage is not assumed free or unlimited' };
  atomic(store.root + '/status.json', report); return report;
}
export function reconcile(store: Store) {
  store.run("UPDATE jobs SET status='uncertain_requires_review' WHERE status='inflight'");
  store.run("UPDATE calls SET status='interrupted_usage_unknown' WHERE status='reserved'"); store.expire(); store.checkpoint(); return status(store);
}
function recordsReady(store: Store, articles: Row[], deadline: string, rejected: Row[], restrictDomains = true): Row[] {
  const records: Row[] = []; const p = policy();
  for (const a of articles) {
    const key = cacheKey(a, p); const job = store.one('SELECT * FROM jobs WHERE key=?', key);
    if (!job?.result) { rejected.push({ id: a.id, content_fingerprint:a.content_fingerprint, reason: 'ai_not_ready', job_status: job?.status ?? 'not_queued' }); continue; }
    const g = JSON.parse(job.result);
    if (!g.generated_at || !Number.isFinite(Date.parse(g.generated_at)) || Date.parse(g.generated_at) > Date.parse(deadline)) { rejected.push({ id: a.id, content_fingerprint:a.content_fingerprint, reason: 'generated_after_deadline' }); continue; }
    try { validate(g, a); } catch { rejected.push({ id: a.id, content_fingerprint:a.content_fingerprint, reason: 'saved_result_failed_current_validation' }); continue; }
    if (!isApproved(a, g, p, deadline)) { rejected.push({ id: a.id, content_fingerprint:a.content_fingerprint, reason: 'ai_review_not_passed' }); continue; }
    const exclusion = articleExclusion(a) ?? titleExclusion(g.title);
    if (exclusion) { rejected.push({ id: a.id, ...exclusion }); continue; }
    a.domain = analyzeDomain(a).primary; a.job_key = key; records.push({ article: a, result: g, status: job.status, calls: store.all('SELECT * FROM calls WHERE job=?', key), ai_review: 'passed' });
  }
  // 逐条审稿已由 reviewDraft 完成：这里只做入刊挑选（栏目/来源配额）与排序，不再做整期二次审稿。
  return restrictDomains ? limitDomains(editionOrder(records, deadline), rejected) : records;
}
export function publisherDraftCapacityReached(store: Store, a: Row, articles: Row[], deadline: string): boolean {
  const p = policy();
  const drafts = articles.flatMap(candidate => {
    const job = store.one('SELECT result,status FROM jobs WHERE key=?', cacheKey(candidate, p));
    if (!job?.result || job.status === 'ai_rejected') return [];
    const result = JSON.parse(job.result);
    if (articleExclusion(candidate) || titleExclusion(result.title ?? '')) return [];
    if (!result.generated_at || !Number.isFinite(Date.parse(result.generated_at)) || Date.parse(result.generated_at) > Date.parse(deadline)) return [];
    try { validate(result, candidate); return [{ article: candidate, result }]; } catch { return []; }
  }).filter(({ article, result }) => {
    if (isApproved(article, result, p, deadline)) return true;
    const key = reviewKey(article, result, p); const review = store.one('SELECT status,attempts FROM jobs WHERE key=?', key);
    if (review?.status === 'uncertain_requires_review' || review?.status === 'failed_validation_review' && review.attempts >= p.max_attempts) return false;
    return !store.one('SELECT id FROM calls WHERE job=? AND cost IS NULL', key);
  });
  return publisherCapacityReached(a, drafts, 3);
}
export function compose(store: Store, now = new Date()) {
  const config = trial(store.root); if (!active(config, now)) return { status: 'trial_disabled_or_expired' };
  const cutoff = stamp(now); const deadline = stamp(at(day(now), '06:15:00'));
  if (now.getTime() < Date.parse(deadline)) return { status: 'generation_deadline_not_reached' };
  const id = 'test-' + day(now); const path = store.root + '/issues/' + id + '/edition.json'; if (existsSync(path)) return read(path);
  const [chosen, rejected] = candidates(store, cutoff, Number.MAX_SAFE_INTEGER); let records = recordsReady(store, chosen, deadline, rejected);
  let rejectedByFloor = rejected; let editorialFloor = 58; let degradedEditorialFloor = false;
  if (records.length < Number(preferences().edition_minimum) && now >= at(day(now), '06:00:00')) {
    // 06:00 后仍凑不够最低篇数时，按 55 分兜底重选一次，并在刊头明确标记，避免整期直接变成 0 篇诊断。
    const [fallbackChosen, fallbackRejected] = candidates(store, cutoff, Number.MAX_SAFE_INTEGER, undefined, 55);
    const fallbackRecords = recordsReady(store, fallbackChosen, deadline, fallbackRejected);
    if (fallbackRecords.length > records.length) { records = fallbackRecords; rejectedByFloor = fallbackRejected; editorialFloor = 55; degradedEditorialFloor = true; }
  }
  const issue = { id, pool_edition: true, quality_policy: 'fidelity-1', edition_quality_policy: 'per-article-review-1', mode: 'daily_24h', selection_window: 'rolling_24h', collection_window_start: writingWindow(now)[1], reuse_previous_day_samples: !!preferences().reuse_previous_day_samples, collection_cutoff: cutoff, generation_cutoff: deadline, frozen_at: stamp(now), articles: records.map(r => r.article), rejected: rejectedByFloor, editorial_floor: editorialFloor, degraded_editorial_floor: degradedEditorialFloor,
    source_health: status(store).sources, shortfall: Math.max(0, Number(preferences().edition_minimum) - records.length), editorial_policy: preferences().domain_policy, source_policy: preferences().source_policy, ai_review: 'passed', kind: records.length >= Number(preferences().edition_minimum) ? 'newsletter' : 'diagnostic', sendable_count: 0, engine: 'typescript' };
  return freezeIssue(store, issue, records);
}
export type SampleRevision = 'initial' | 'serif' | 'serif-retry' | 'makeup' | 'acceptance' | 'acceptance-retry';
export function samplePath(root: string, revision: SampleRevision = 'initial') {
  if (!['initial', 'serif', 'serif-retry', 'makeup', 'acceptance', 'acceptance-retry'].includes(revision)) throw new Error('invalid_sample_revision');
  if (revision === 'acceptance' || revision === 'acceptance-retry') return root + '/durable/ts-launch-' + revision + '-' + day() + '.json';
  if (revision === 'makeup') return root + '/durable/ts-launch-makeup-' + day() + '.json';
  return root + (revision === 'initial' ? '/durable/ts-launch.json' : '/durable/ts-launch-' + revision + '.json');
}
export async function launchSample(store: Store, revision: SampleRevision = 'initial', deps: PaidDependencies = {}) {
  if (!store.authoritative) throw new Error('launch_requires_authoritative_private_git');
  const t = trial(store.root); if (!t.enabled || !t.model_enabled || Date.now() >= trialDeadline(t)) return { status: 'trial_or_model_disabled_or_expired' };
  const path = samplePath(store.root, revision); const p = policy();
  if (!existsSync(path)) {
    const check = await inspectRules(p); console.log(JSON.stringify({ stage: 'launch_pricing_preflight', ...check }));
    if (!check.verified) return { status: 'official_rules_unconfirmed', pricing: check };
    const cutoff = stamp(); const [selected, rejected] = candidates(store, cutoff, Number.MAX_SAFE_INTEGER); const chosen = writingOrder(selected); queue(store, chosen, p);
    const spec = { id: (revision === 'initial' ? 'sample-ts-launch-' : 'sample-ts-' + revision + '-') + day(), mode: revision === 'makeup' ? 'manual_makeup_24h' : 'current_24h_sample', makeup_for: revision === 'makeup' ? 'test-' + day() : null, pool_edition: true, articles: chosen, rejected, collection_cutoff: cutoff,
      generation_cutoff: stamp(new Date(Math.min(Date.parse(cutoff) + (revision === 'acceptance-retry' ? 75 : 30) * 60000, trialDeadline(t), pricingDeadline(p)))), created_at: stamp(), source_health: status(store).sources };
    atomic(path, store.shrink(spec)); store.checkpoint();
  }
  const spec = store.expand(read(path)); const out = store.root + '/issues/' + spec.id + '/edition.json'; if (existsSync(out)) return read(out);
  const permit = { mode: 'internal_test_anytime', issue_id: spec.id, expires_at: spec.generation_cutoff }; const attempted = attemptedVersions(store);
  const callsBefore = store.one('SELECT COUNT(*) n FROM calls')!.n;
  const report: Row = { sample: spec.id, revision, started_at: stamp(), scanned: 0, admitted: 0, skipped: {}, drafts: 0, reviewed: 0,
    approved: 0, selection: 'per_article_review', stop: null, terminal: null };
  const skip = (reason: string) => { report.skipped[reason] = (report.skipped[reason] ?? 0) + 1; };
  for (const a of spec.articles) {
    report.scanned++;
    // 全局阻断（预算、凭据、规则、许可）之后不再发起任何新请求，但候选循环继续记录跳过原因。
    if (report.stop) { skip('stopped_by_' + report.stop.stage); continue; }
    const completed = recordsReady(store, spec.articles, spec.generation_cutoff, [], false);
    const ready = recordsReady(store, spec.articles, spec.generation_cutoff, []).length;
    if (completed.length >= Number(preferences().candidate_target) && ready >= Number(preferences().edition_maximum)) { report.terminal = 'targets_reached'; break; }
    // 正文准入与单篇失败都在这里分类：单篇问题只跳过本条，只有全局阻断才停整轮。
    const admission = contentAdmission(a);
    if (admission) { skip(admission); spec.rejected.push({ id: a.id, content_fingerprint: a.content_fingerprint, reason: admission }); continue; }
    report.admitted++;
    if (publisherCapacityReached(a, completed, 3)) { skip('publisher_capacity'); continue; }
    if (!store.one('SELECT result FROM jobs WHERE key=?', a.job_key)?.result && publisherDraftCapacityReached(store, a, spec.articles, spec.generation_cutoff)) { skip('publisher_draft_capacity'); continue; }
    if (completed.filter(r => r.article.domain === analyzeDomain(a).primary).length >= Number((preferences().domain_policy as Row).maximum_per_domain) * 3) { skip('domain_capacity'); continue; }
    if (!attempted.has(a.job_key) && attempted.size >= Number(preferences().new_versions_per_day)) { skip('daily_new_version_limit'); continue; }
    let job = store.one('SELECT * FROM jobs WHERE key=?', a.job_key)!;
    while (!job.result && job.attempts < p.max_attempts) {
      const before = store.one('SELECT COUNT(*) n FROM calls')!.n;
      const blocked = await paidRequest(store, job.key, a, p, permit, deps); job = store.one('SELECT * FROM jobs WHERE key=?', a.job_key)!;
      const after = store.one('SELECT COUNT(*) n FROM calls')!.n; if (after > before) attempted.add(job.key);
      if (blocked) {
        spec.rejected.push({ id: a.id, content_fingerprint: a.content_fingerprint, reason: blocked });
        if (GLOBAL_BLOCKS.includes(blocked)) report.stop = { stage: 'writing', reason: blocked }; else skip('writing_' + blocked);
        break;
      }
      if (after === before || job.status !== 'failed_validation_review') break;
    }
    if (job.result) {
      report.drafts++;
      const reviewed = await reviewSampleDraft(store, job, a, p, permit, deps);
      report.reviewed++; if (reviewed === 'ai_approved') report.approved++;
      if (GLOBAL_BLOCKS.includes(reviewed)) report.stop = { stage: 'review', reason: reviewed };
      else if (reviewed === 'ai_rejected' && !report.stop && prepareRevision(store, store.one('SELECT * FROM jobs WHERE key=?', job.key)!, p)) {
        const revised = store.one('SELECT * FROM jobs WHERE key=?', job.key)!;
        const blocked = await paidRequest(store, job.key, JSON.parse(revised.article), p, permit, deps);
        if (blocked) { if (GLOBAL_BLOCKS.includes(blocked)) report.stop = { stage: 'revision', reason: blocked }; else skip('revision_' + blocked); }
        const after = store.one('SELECT * FROM jobs WHERE key=?', job.key)!;
        if (after.result) {
          const again = await reviewSampleDraft(store, after, a, p, permit, deps);
          if (again === 'ai_approved') report.approved++;
          if (GLOBAL_BLOCKS.includes(again)) report.stop = { stage: 'revision_review', reason: again };
        }
      }
    }
    const pool = recordsReady(store, spec.articles, spec.generation_cutoff, [], false);
    console.log(JSON.stringify({ stage: 'launch_progress', sample: spec.id, candidates_ready: pool.length,
      ready: recordsReady(store, spec.articles, spec.generation_cutoff, []).length, attempted_versions: attempted.size }));
  }
  const records = recordsReady(store, spec.articles, spec.generation_cutoff, spec.rejected);
  report.articles = records.length; report.shortfall = Math.max(0, Number(preferences().edition_minimum) - records.length);
  report.model_requests = store.one('SELECT COUNT(*) n FROM calls')!.n - callsBefore;
  report.finished_at = stamp();
  report.terminal = report.terminal ?? (report.stop ? 'blocked_at_' + report.stop.stage
    : records.length >= Number(preferences().edition_minimum) ? 'newsletter_frozen' : 'insufficient_content');
  atomic(store.root + '/durable/sample-reports/' + spec.id + '.json', report);
  console.log(JSON.stringify({ stage: 'launch_report', ...report }));
  const issue = { ...spec, quality_policy: 'fidelity-1', edition_quality_policy: 'per-article-review-1', articles: records.map(r => r.article), shortfall: Math.max(0, Number(preferences().edition_minimum) - records.length),
    editorial_policy: preferences().domain_policy, source_policy: preferences().source_policy, ai_review: 'passed',
    is_trial_day: false, kind: records.length >= Number(preferences().edition_minimum) ? 'newsletter' : 'diagnostic', engine: 'typescript' };
  return freezeIssue(store, issue, records);
}
export async function verifyApi(store: Store) {
  if (!store.authoritative) throw new Error('acceptance_requires_authoritative_private_git');
  const t = trial(store.root); if (!t.enabled || !t.model_enabled || Date.now() >= trialDeadline(t)) return { status: 'trial_or_model_disabled_or_expired' };
  const path = store.root + '/durable/ts-api-acceptance.json'; const p = policy();
  if (!existsSync(path)) {
    const [chosen] = candidates(store, stamp(), 1); if (!chosen.length) return { status: 'no_eligible_acceptance_article' }; queue(store, chosen, p);
    atomic(path, { mode: 'internal_test_anytime', issue_id: 'test-ts-api-' + day(), job_key: chosen[0].job_key, expires_at: stamp(new Date(Math.min(Date.now() + 30 * 60000, trialDeadline(t)))) }); store.checkpoint();
  }
  const permit = read(path); const job = store.one('SELECT * FROM jobs WHERE key=?', permit.job_key)!;
  const blocked = await paidRequest(store, job.key, JSON.parse(job.article), p, permit);
  const result = { status: blocked ?? store.one('SELECT status FROM jobs WHERE key=?', job.key)!.status, mail_sent: false, is_trial_day: false, accounting: status(store).calls };
  atomic(store.root + '/durable/ts-api-verification.json', result); store.checkpoint(); return result;
}
export async function deliver(store: Store, sample = false, now = new Date(), revision: SampleRevision = 'initial', deps: DeliveryDeps = {}) {
  const t = trial(store.root); const { hour, minute } = localParts(now);
  if (!sample && (!active(t, now) || hour < 6 || hour >= 9 || hour === 6 && minute < 30)) return { status: 'outside_0630_0900_delivery_window' };
  let id: string;
  if (sample) { const path = samplePath(store.root, revision); if (!existsSync(path)) return { status: 'sample_missing' }; id = read(path).id; }
  else id = 'test-' + day(now);
  if (!existsSync(store.root + '/issues/' + id + '/edition.json')) return { status: 'edition_missing_do_not_send' };
  if (sample) {
    // 样刊发送前必须先是合格早报：诊断刊只留作排障记录，绝不发到测试邮箱。
    const edition = read(store.root + '/issues/' + id + '/edition.json');
    const items = (edition.articles ?? []).length;
    if (edition.kind !== 'newsletter' || items < Number(preferences().edition_minimum))
      return { status: 'sample_not_qualified_do_not_send', issue: id, kind: edition.kind, articles: items, required: Number(preferences().edition_minimum) };
  }
  if (!sample) id = refreshDeliveryIssue(store, id, now);
  // 诊断刊只作为排障记录投给内部地址，不能当作早报发给订阅者。
  if (!sample && read(store.root + '/issues/' + id + '/edition.json').kind === 'diagnostic')
    return sendOnce(store, id, { ...deps, subscribers: async () => [RECIPIENT] });
  return sendOnce(store, id, (revision === 'acceptance' || revision === 'acceptance-retry') && sample ? { ...deps, subscribers: async () => [RECIPIENT] } : deps);
}
export function reportTrial(store: Store, now = new Date()) {
  const t = trial(store.root); const receipts = files(store.root + '/deliveries').map(read); const days = [];
  const count = t.testing_period === 'continuous' ? Math.max(0, Math.floor((at(day(now), '00:00:00').getTime() - at(t.start, '00:00:00').getTime()) / 86400000) + 1) : t.days;
  for (let i = 0; i < count; i++) {
    const date = day(new Date(at(t.start, '00:00:00').getTime() + i * 86400000)); const id = 'test-' + date;
    const path = store.root + '/issues/' + id + '/edition.json'; let issue = existsSync(path) ? read(path) : null;
    const accepted = receipts.find(r => (r.issue === id || r.issue.startsWith(id + '-r-')) && r.status === 'smtp_accepted');
    if (accepted && existsSync(store.root + '/issues/' + accepted.issue + '/edition.json')) issue = read(store.root + '/issues/' + accepted.issue + '/edition.json'); const delivery = receipts.filter(r => (r.issue === id || r.issue.startsWith(id + '-r-'))).map(r => r.status);
    const overdue = date < day(now) || date === day(now) && localParts(now).hour >= 9;
    const outcome = issue?.kind === 'diagnostic' ? 'insufficient_content' : accepted ? (Date.parse(accepted.accepted_at) < at(date, '06:31:00').getTime() ? 'on_time' : 'delayed') : delivery.some(s => ['sending', 'unknown_do_not_retry'].includes(s)) ? 'delivery_unknown' : overdue ? 'missed' : 'pending';
    days.push({ day: date, outcome, accepted_at: accepted?.accepted_at ?? null, delay_seconds: accepted?.accepted_at ? Math.max(0, Math.floor((Date.parse(accepted.accepted_at) - at(date, '06:30:00').getTime()) / 1000)) : null, status: issue?.kind ?? 'missing', reason: overdue && !delivery.includes('smtp_accepted') ? 'scheduler_missed_delivery_deadline' : null,
      generated: issue?.articles.length ?? 0, edition_review: issue?.edition_quality_policy ?? 'not_available_for_historical_issue',
      quality_metrics: issue ? { sources: new Set(issue.articles.map((a: Row) => a.source)).size, domains: Object.fromEntries([...new Set(issue.articles.map((a: Row) => a.domain))].map(d => [String(d), issue.articles.filter((a: Row) => a.domain === d).length])),
        excluded: (issue.rejected ?? []).reduce((acc: Row, r: Row) => { acc[r.reason] = (acc[r.reason] ?? 0) + 1; return acc; }, {}) } : null,
      editorial_assessment: (() => { const p = store.root + '/durable/editorial-scores/' + date + '.json'; return existsSync(p) ? read(p) : { status: 'pending_assessment', target: 85 }; })(),
      inbox_feedback: (() => { const p = store.root + '/durable/reader-feedback/' + date + '.json'; return existsSync(p) ? read(p) : { status: 'not_verified' }; })(), delivery, manual_makeup_delivery: receipts.filter(r => r.issue === 'sample-ts-makeup-' + date).map(r => r.status), ai_review: issue?.quality_policy === 'fidelity-1' ? 'passed_for_included_articles' : 'not_verified', normal_edition: !!issue && issue.quality_policy === 'fidelity-1' && issue.kind === 'newsletter' && delivery.includes('smtp_accepted') });
  }
  const runtime = { authority: store.localAuthority ? 'nas' : store.syncGit ? 'github_private' : 'offline_copy', version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version };
  const result = { runtime, testing_period: t.testing_period ?? 'fixed_seven_days', expires_at: t.expires_at, days, completed_normal_editions: days.filter(d => d.normal_edition).length, accounting: status(store).calls, ai_review_outcomes: store.all("SELECT status,COUNT(*) count FROM jobs WHERE json_extract(article,'$.task_kind')='review' AND json_extract(article,'$.url') NOT LIKE 'https://example.invalid/quality/%' GROUP BY status"), quality_control: 'ai_fidelity_review', bill_paid: 'not_verified', engine: 'typescript' };
  atomic(store.root + '/trial-report.json', result); store.checkpoint(); return result;
}
export function collectionIntervalMinutes(now: Date, profile = process.env.NEWS_COLLECTION_PROFILE): number {
  const { hour, minute } = localParts(now);
  return profile === 'nas_balanced' && hour >= 4 && (hour < 6 || hour === 6 && minute < 15) ? 15 : 30;
}
export function due(store: Store, now = new Date()) {
  const t = trial(store.root); const enabled = active(t, now); const { hour, minute } = localParts(now); const morning = hour >= 6 && hour < 9;
  const path = store.root + '/source-health.json'; const observed = existsSync(path) ? read(path).at : null;
  let collect = !observed || now.getTime() - Date.parse(observed) >= 1800000;
  if (process.env.NEWS_COLLECTION_PROFILE === 'nas_balanced') {
    const interval = collectionIntervalMinutes(now) * 60000;
    collect = !observed || !Number.isFinite(Date.parse(observed)) || Math.floor(now.getTime() / interval) > Math.floor(Date.parse(observed) / interval);
  }
  if (hour === 5 && minute >= 55 && (!observed || Number(observed.slice(14, 16)) < 50)) collect = true;
  return { compose: enabled && now >= at(day(now), '06:15:00') && !existsSync(store.root + '/issues/test-' + day(now) + '/edition.json'),
    deliver: enabled && morning && (hour > 6 || minute >= 30), collect: collect && !(hour >= 6 && (hour > 6 || minute >= 15) && hour < 9), enrich: enabled && t.model_enabled && gate(policy(), now, true, undefined, trialDeadline(t)) === null, maintain: true };
}

export function refreshDeliveryIssue(store: Store, id: string, now: Date): string {
  const original = store.expand(read(store.root + '/issues/' + id + '/edition.json'));
  if (original.kind === 'diagnostic') return id;
  // Do not create a new identity after any accepted/uncertain claim for this daily family.
  const family = files(store.root + '/deliveries').map(read).find(r => (r.issue === id || r.issue.startsWith(id + '-r-')) && !['failed_before_send', 'not_sent_outside_window', 'expired_not_sent'].includes(r.status));
  if (family) return family.issue;
  const cutoff = now.getTime();
  const retained = original.articles.filter((a: Row) => Date.parse(a.published_at) >= cutoff - 86400000 && Date.parse(a.published_at) <= cutoff);
  if (retained.length === original.articles.length) return id;
  const revision = id + '-r-' + digest(pyjson(retained.map((a: Row) => a.id))).slice(0, 12);
  if (existsSync(store.root + '/issues/' + revision + '/edition.json')) return revision;
  const rejected = [...original.rejected, ...original.articles.filter((a: Row) => !retained.includes(a)).map((a: Row) => ({ id: a.id, content_fingerprint:a.content_fingerprint, reason: 'expired_before_delivery' }))]; const records = recordsReady(store, retained, original.generation_cutoff, rejected);
  freezeIssue(store, { ...original, id: revision, parent_issue: id, frozen_at: stamp(now), collection_cutoff: stamp(now),
    articles: records.map(r => r.article), rejected, kind: records.length >= Number(preferences().edition_minimum) ? 'newsletter' : 'diagnostic' }, records);
  return revision;
}
