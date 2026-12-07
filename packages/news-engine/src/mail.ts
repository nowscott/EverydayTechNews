import { VERSION } from './ranking.ts';
import { limitDomains } from './editorial-policy.ts';
import { editionOrder } from './editor.ts';
import nodemailer from 'nodemailer';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { Store, files } from './store.ts';
import { atomic, read, digest, RECIPIENT, trialDeadline, trial, stamp, active, day, at, localParts, type Row } from './core.ts';
import { isApproved, draftHash } from './quality.ts';
import { policy } from './core.ts';
import { internalTestSubscribers, resolveTestSubscribers } from './subscribers.ts';
import { validate, codepoints } from './model.ts';
export const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' })[c]!);
const write = (p: string, value: string) => writeFileSync(p, value, { mode: 0o600 });
export function buildEmail(issue: Row, records: Row[]): [string, string] {
  const usable = records.filter(r => r.result);
  const pick = usable.find(r => r.article.column === 'hn_pick');
  const shown = [...usable.filter(r => r !== pick).slice(0, pick ? 19 : 20), ...(pick ? [pick] : [])];
  const date = issue.collection_cutoff.slice(0, 10).replaceAll('-', '.');
  const sources = new Set(shown.map(r => r.article.source)).size;
  const minutes = Math.max(1, Math.round(shown.reduce((n, r) => n + codepoints(r.result.summary), 0) / 350));
  // 发送内容不再带任何测试字样：试运行与正式使用同一份文案和版式，仅收件人不同。
  const notice = 'AI编写及自动校验，原始来源未经独立核实。';
  const plain = [`每日科技早报｜${date}`, notice, `${shown.length} 条科技动态 · AI编写及自动校验`, `采集截止：${issue.collection_cutoff} 上海时间`, `本期 ${shown.length} 条 / ${sources} 个来源 / 约 ${minutes} 分钟`, '今日速览'];
  const toc = shown.map((r, i) => { plain.push(`${String(i + 1).padStart(2, '0')}. ${r.result.title}`); return `<tr><td style="width:28px;color:#829177;font-size:12px;vertical-align:top;padding:7px 0">${String(i + 1).padStart(2, '0')}</td><td style="padding:6px 0;font-size:14px;line-height:1.65"><a href="${escape(r.article.url)}" style="color:#20251f;text-decoration:none">${escape(r.result.title)}</a></td></tr>`; }).join('');
  const blocks = shown.map((r, i) => {
    const a = r.article; const g = r.result; validate(g, a);
    const isPick = a.column === 'hn_pick'; const lead = i < 5 || isPick;
    const label = isPick ? 'HN 精选' : i < 5 ? '今日重点' : '精编短讯'; const summary = lead ? g.summary : g.short_summary;
    if (!summary) throw new Error('short_summary_required');
    const group = isPick
      ? `<tr><td class="pad" style="padding:34px 36px 12px"><div style="border-top:2px solid #1a2718;padding-top:18px"><span style="background:#d7f783;padding:5px 12px;font-size:13px;font-weight:800">✦ HN 精选</span><p style="margin:10px 0 0;font-size:12px;line-height:1.8;color:#66715e">今天 Hacker News 上讨论最多的一篇长文，我们读到了原文与发表时间；原文发表于 ${escape(String(a.published_at).slice(0, 10))}，不是今天的新闻。</p></div></td></tr>`
      : i === 0 || i === 5 ? `<tr><td class="pad" style="padding:32px 36px 12px"><span style="background:#d7f783;padding:5px 12px;font-size:13px;font-weight:800">${i < 5 ? '✦' : '＋'} ${label}</span></td></tr>` : '';
    const points = lead ? g.points.map((p: string) => `<p style="font-size:14px;color:#4d574c;line-height:1.8">• ${escape(p)}</p>`).join('') : '';
    const why = lead && g.why ? `<p style="padding:12px 14px;border-left:3px solid #a6ca58;background:#f6f9ee;font-size:14px;line-height:1.8"><strong>为什么值得关注</strong><br>${escape(g.why)}</p>` : '';
    const pending = isApproved(a, g, policy()) ? 'AI编写及自动校验' : '未通过AI验收，不可发送';
    plain.push('', `${i + 1} / ${label}`, g.title, summary, ...(lead ? g.points : []), lead ? g.why : '', `${a.source_name}${a.content_origin === 'hn_show_original_post' ? ' · 开发者自述' : ''} / ${a.published_at} 上海时间${isPick && a.community_score ? ` / HN ${a.community_score} 分` : ''}`, isPick && a.discussion_url ? `${a.url}\nHN 讨论：${a.discussion_url}` : a.url, pending);
    return group + `<tr><td class="pad" style="padding:18px 36px 25px"><p style="font-size:11px;color:#73816b;font-weight:700">${String(i + 1).padStart(2, '0')} / ${label}${a.domain ? ' · ' + escape(a.domain) : ''}${isPick && a.community_score ? ` · HN ${a.community_score} 分${a.discussion_url ? ` · <a href="${escape(a.discussion_url)}" style="color:#526b32">讨论</a>` : ''}` : ''}</p><h2 style="font-size:22px;line-height:1.5;margin:0 0 14px"><a href="${escape(a.url)}" style="color:#111b12;text-decoration:none">${escape(g.title)}</a></h2><p style="font-size:16px;line-height:1.95;color:#353f35;overflow-wrap:anywhere">${escape(summary)}</p>${points}${why}<p style="font-size:11px;color:#768071;line-height:1.8">${escape(a.source_name)}${a.content_origin === 'hn_show_original_post' ? ' · 开发者自述' : ''} · ${escape(a.published_at.slice(5, 16).replace('T', ' '))}（上海时间）<br><span style="color:#8a6542">${pending}</span>　<a href="${escape(a.url)}" style="color:#526b32">阅读原文 ↗</a></p><div style="margin-top:25px;border-bottom:1px solid #e8eae3"></div></td></tr>`;
  }).join('');
  const health = issue.source_health?.sources ?? [];
  const coverage = health.length ? `采集状态：${health.filter((s: Row) => s.ok).length}/${health.length} 路可用；${health.reduce((n: number, s: Row) => n + (s.discovery_only ?? 0), 0)} 条仅供发现线索，不据此补写正文。` : '采集范围有限，来源健康详情见内部审阅记录。';
  plain.push('', coverage, '来源范围有限，企业自述未经独立核实。模型处理及后续分发用途条件仍需核实。');
  const doc = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>每日科技早报</title><style>@media only screen and (max-width:520px){.outer{padding:0!important}.pad{padding-left:23px!important;padding-right:23px!important}.hero{font-size:34px!important}.card{border:0!important}}</style></head><body style="margin:0;background:#edf0e9;font-family:'Songti SC','Noto Serif CJK SC','Source Han Serif SC','STSong','SimSun',Georgia,'Times New Roman',serif;color:#172016;-webkit-text-size-adjust:100%"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td class="outer" align="center" style="padding:28px 12px"><table role="presentation" class="card" width="680" cellspacing="0" cellpadding="0" style="width:100%;max-width:680px;background:#fff;border:1px solid #e1e6dc;border-collapse:collapse"><tr><td class="pad" style="padding:25px 36px 0;border-top:7px solid #182719"><table role="presentation" width="100%"><tr><td style="font-size:11px;font-weight:800;letter-spacing:2px">EVERYDAY TECH NEWS</td><td align="right" style="font-size:11px;color:#65715d">${date}</td></tr></table></td></tr><tr><td class="pad" style="padding:34px 36px 26px"><p><span style="background:#d7f783;padding:6px 10px;font-size:11px;font-weight:800">MORNING BRIEF</span></p><h1 class="hero" style="margin:0;font-size:42px;line-height:1.25;letter-spacing:-1.5px">早上好，<br>科技世界有新消息。</h1><p style="color:#66715e;font-size:13px;line-height:1.8">${shown.length} 条科技动态 / ${sources} 个来源 / 约 ${minutes} 分钟</p></td></tr><tr><td class="pad" style="padding:0 36px 26px"><table role="presentation" width="100%" style="background:#f6f7f1;border-left:3px solid #b8d66b"><tr><td style="padding:12px 15px;font-size:12px;line-height:1.8;color:#637054"><strong>最近24小时早报</strong><br>${notice}<br>${shown.length} 条科技动态 · AI编写及自动校验<br>采集截止：${escape(issue.collection_cutoff.slice(5, 10).replace('-', '月'))}日 ${escape(issue.collection_cutoff.slice(11, 16))}（上海时间）</td></tr></table></td></tr><tr><td class="pad" style="padding:0 36px 22px"><div style="border-top:2px solid #1a2718;padding-top:18px"><h2 style="font-size:15px">今日速览 / AT A GLANCE</h2><table role="presentation" width="100%" cellspacing="0" cellpadding="0">${toc}</table></div></td></tr>${blocks}<tr><td class="pad" style="padding:8px 36px 32px;font-size:12px;line-height:1.9;color:#7b8374">${escape(coverage)}<br>来源范围有限，企业自述未经独立核实。<br>模型处理与后续分发用途条件仍需核实。</td></tr><tr><td class="pad" style="padding:24px 36px;background:#172719;color:#dce4d4;font-size:11px;line-height:1.9"><strong>EVERYDAY TECH NEWS · 每日科技早报</strong><br>AI编写及自动校验；原始来源未经独立核实。<br>版式版本 morning-4-pool-ts-serif</td></tr></table></td></tr></table></body></html>`;
  return [doc, plain.filter(Boolean).join('\n\n')];
}
export function freezeIssue(store: Store, issue: Row, records: Row[]) {
  if (issue.editorial_policy) {
    const checked = limitDomains(editionOrder(structuredClone(records), issue.generation_cutoff));
    if (checked.length !== records.length || checked.some((r, i) => r.article.id !== records[i].article.id)) throw new Error('editorial_policy_changed_before_freeze');
  }
  if (issue.quality_policy === 'fidelity-1') {
    if (records.some(r => !isApproved(r.article, r.result, policy(), issue.generation_cutoff))) throw new Error('freeze_requires_ai_approval');
    issue.approved_drafts = Object.fromEntries(records.map(r => [r.article.id, { hash: draftHash(r.result), review_key: r.result.ai_review.key }]));
  }
  const root = store.root; const out = root + '/issues/' + issue.id;
  if (store.one('SELECT id FROM issues WHERE id=?', issue.id) || (() => { try { read(out + '/edition.json'); return true; } catch { return false; } })()) throw new Error('edition_already_frozen');
  mkdirSync(out, { recursive: true }); const review = root + '/transient/reviews/' + issue.id; mkdirSync(review, { recursive: true });
  let [doc, plain] = buildEmail(issue, records);
  if (issue.kind === 'diagnostic') {
    write(review + '/draft-email.html', doc); write(review + '/draft-email.txt', plain);
    const counts: Row = {}; for (const r of issue.rejected) counts[r.reason] = (counts[r.reason] ?? 0) + 1;
    plain = `早报异常诊断\nAI编写及自动校验。\n本期仅 ${records.length} 条通过自动验收，未达到15条，不发送正常早报。\n采集截止：${issue.collection_cutoff}\n生成截止：${issue.generation_cutoff}\n${JSON.stringify(counts, null, 2)}\n来源健康：\n${JSON.stringify(issue.source_health, null, 2)}`;
    doc = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>早报异常诊断</title><body style="font:16px/1.8 Georgia,serif;max-width:680px;margin:24px auto;padding:20px"><h1>早报异常诊断</h1><pre style="font-family:inherit;white-space:pre-wrap;overflow-wrap:anywhere">' + escape(plain) + '</pre></body></html>';
  }
  write(out + '/email.html', doc); write(out + '/email.txt', plain); issue.html_sha256 = digest(doc); issue.text_sha256 = digest(plain);
  atomic(review + '/comparison-full.json', { issue, records });
  write(review + '/review.html', '<!doctype html><meta charset="utf-8"><h1>自动验收证据对照</h1>' + records.map(r => '<h2>' + escape(r.article.title) + '</h2><pre style="white-space:pre-wrap">' + escape(r.article.text) + '</pre><pre style="white-space:pre-wrap">' + escape(JSON.stringify(r.result, null, 2)) + '</pre>').join(''));
  const csv = [['文章ID', '中文标题', '原文链接', '关键事实错误', '无依据陈述', '遗漏', '修改需求', 'AI验收', '调用次数', '估算费用元'], ...records.map(r => [r.article.id, r.result.title, r.article.url, '见验收记录', '见验收记录', '见验收记录', '见验收记录', r.result.ai_review?.result?.verdict ?? '未通过', r.calls.length, r.calls.reduce((n: number, c: Row) => n + (c.cost ?? 0), 0)])];
  write(out + '/review.csv', '\ufeff' + csv.map(row => row.map(cell => '"' + (/^[=+@-]/.test(String(cell)) ? "'" : '') + String(cell).replaceAll('"', '""') + '"').join(',')).join('\r\n') + '\r\n');
  atomic(out + '/comparison.json', store.shrink({ issue, records, sendable_count: 0, cost_is_estimate: true }));
  atomic(out + '/ranking.json', { version: VERSION, selected: issue.articles.map((a: Row) => ({ id: a.id, domain: a.domain, domain_analysis: a.domain_analysis, ranking: a.ranking })), rejected: issue.rejected });
  const frozen = store.shrink(issue); atomic(out + '/edition.json', frozen);
  store.run('INSERT INTO issues VALUES (?,?)', issue.id, JSON.stringify(issue)); store.checkpoint();
  // 记下这一期用过的「HN 精选」，供下一期去重：同一链接永不复用，同一站点 14 天内不再出现。
  const usedPicks = issue.articles.filter((a: Row) => a.column === 'hn_pick');
  if (usedPicks.length) {
    const ledger = root + '/durable/hn-picks.json';
    const prior = (() => { try { return read(ledger).picks ?? []; } catch { return []; } })();
    atomic(ledger, { picks: [...prior, ...usedPicks.map((a: Row) => ({ date: issue.generation_cutoff ?? stamp(), url: a.url, host: a.publisher_host ?? null }))].slice(-120) });
  }
  return frozen;
}

export type DeliveryDeps = { transport?: any; now?: () => Date; authorize?: () => Promise<boolean>; subscribers?: () => Promise<string[]> };
export async function sendOnce(store: Store, issueId: string, deps: DeliveryDeps = {}): Promise<Row> {
  if (!/^[A-Za-z0-9_-]+$/.test(issueId)) throw new Error('invalid_issue');
  const config = trial(store.root); const now = deps.now?.() ?? new Date();
  if (!config.enabled || !config.delivery_enabled || now.getTime() >= trialDeadline(config)) return { status: 'trial_or_delivery_disabled_or_expired' };
  if (read(store.root + '/test-delivery-config.json').allowed_recipient !== RECIPIENT) throw new Error('recipient_not_explicitly_authorized');
  if (!store.authoritative && !deps.transport) throw new Error('smtp_requires_authoritative_checkpoint');
  // Resolve the complete audience before SMTP; only a valid NAS backup can replace an unavailable Notion response.
  // authorize is the legacy single-recipient test seam, never a production fallback.
  const audience = deps.subscribers ?? (deps.authorize ? async () => await deps.authorize!() ? [RECIPIENT] : [] : async () => {
    if (!store.localAuthority) return internalTestSubscribers();
    try {
      const result = await resolveTestSubscribers(store.root, issueId.startsWith('test-') ? at(day(deps.now?.() ?? new Date()), '09:00:00') : new Date((deps.now?.() ?? new Date()).getTime() + 120000));
      atomic(store.root + '/subscriber-backups/premium-report.json', result.report);
      return result.subscribers;
    } catch (error) {
      atomic(store.root + '/subscriber-backups/premium-report.json', { source: 'unavailable', reason: (error as Error).message, at: new Date().toISOString() });
      throw error;
    }
  });
  const recipients = [...new Set(await audience())];
  if (recipients.some(email => !/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(email))) throw new Error('invalid_test_subscriber');
  if (!recipients.length) return { status: 'notion_recipient_not_eligible' };
  const deliveries: Row[] = [];
  for (const recipient of recipients) deliveries.push(await sendRecipient(store, issueId, recipient, deps));
  if (deliveries.length === 1) return deliveries[0];
  return { status: deliveries.every(r => r.status === 'smtp_accepted') ? 'smtp_accepted' : 'partial_delivery', deliveries };
}
async function sendRecipient(store: Store, issueId: string, recipient: string, deps: DeliveryDeps): Promise<Row> {
  if (!/^[A-Za-z0-9_-]+$/.test(issueId)) throw new Error('invalid_issue');
  const config = trial(store.root); const now = deps.now?.() ?? new Date();
  if (!config.enabled || !config.delivery_enabled || now.getTime() >= trialDeadline(config)) return { status: 'trial_or_delivery_disabled_or_expired' };
  if (read(store.root + '/test-delivery-config.json').allowed_recipient !== RECIPIENT) throw new Error('recipient_not_explicitly_authorized');
  if (!store.authoritative && !deps.transport) throw new Error('smtp_requires_authoritative_checkpoint');
  const folder = store.root + '/issues/' + issueId; const edition = read(folder + '/edition.json');
  if (edition.kind !== 'diagnostic') {
    for (const a of store.expand(edition).articles) {
      const job = store.one('SELECT result FROM jobs WHERE key=?', a.job_key ?? '');
      if (!job?.result || edition.approved_drafts?.[a.id]?.hash !== draftHash(JSON.parse(job.result)) || !isApproved(a, JSON.parse(job.result), policy(), edition.generation_cutoff)) throw new Error('unapproved_edition_do_not_send');
    }
  }
  const html = readFileSync(folder + '/email.html', 'utf8'); const text = readFileSync(folder + '/email.txt', 'utf8');
  if (digest(html) !== edition.html_sha256 || digest(text) !== edition.text_sha256) throw new Error('frozen_content_changed_do_not_send');
  if (edition.kind !== 'diagnostic' && edition.quality_policy !== 'fidelity-1') throw new Error('legacy_edition_not_approved');
  // 实际发送内容不允许残留测试字样；试运行与正式共用同一份正文。
  if (/【测试】|测试刊|内部试刊|测试邮件/.test(html + '\n' + text)) throw new Error('test_label_in_sent_content');
  if (/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/.test(html + '\n' + text)) throw new Error('credential_like_text_blocked');
  for (const path of files(store.root + '/deliveries')) {
    const old = read(path); if (old.issue === issueId && old.recipient === recipient && !['failed_before_send', 'not_sent_outside_window', 'expired_not_sent'].includes(old.status)) return { ...old, reused: true };
  }
  const sender = process.env.SENDING_ACCOUNT; const password = process.env.SENDING_PASSWORD; const server = process.env.SERVER;
  if (!sender || !/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(sender) || !password || !server) return { status: 'missing_test_smtp_configuration' };
  const fingerprint = digest(recipient + '\0' + issueId + '\0' + html + '\0' + text);
  const subject = edition.kind === 'diagnostic' ? `早报异常诊断｜${edition.collection_cutoff.slice(0, 10)}` : `今日科技早报｜${edition.collection_cutoff.slice(0, 10)}｜${edition.articles.length}条精选`;
  const previous = (() => { try { return read(store.root + '/deliveries/' + fingerprint + '.json'); } catch { return {}; } })();
  if ((previous.attempts ?? 0) >= 3 || previous.retry_after && now.getTime() < Date.parse(previous.retry_after)) return { status: 'smtp_retry_pending_or_exhausted' };
  const receipt: Row = { issue: issueId, recipient, subject, message_id: `<premium-${fingerprint.slice(0, 32)}@${sender.split('@')[1]}>`, status: 'sending', attempts: (previous.attempts ?? 0) + 1, started_at: stamp(now), model_content_generated: edition.articles.length > 0, engine: 'typescript' };
  const path = store.root + '/deliveries/' + fingerprint + '.json'; const save = () => { atomic(path, receipt); store.checkpoint(); };
  save(); // Claim is remotely durable before creating an SMTP connection.
  const sendingTime = deps.now?.() ?? new Date(); const sendingParts = localParts(sendingTime);
  if (sendingTime.getTime() >= trialDeadline(config) || (issueId.startsWith('test-') && (!active(config, sendingTime) || !issueId.startsWith('test-' + day(sendingTime)) || sendingParts.hour < 6 || sendingParts.hour >= 9 || sendingParts.hour === 6 && sendingParts.minute < 30))) {
    receipt.status = 'not_sent_outside_window'; save(); return receipt;
  }
  if (issueId.startsWith('test-') && edition.kind !== 'diagnostic' && edition.articles.some((a: Row) => !Number.isFinite(Date.parse(a.published_at)) || Date.parse(a.published_at) < sendingTime.getTime() - 86400000 || Date.parse(a.published_at) > sendingTime.getTime())) {
    receipt.status = 'expired_not_sent'; save(); return receipt;
  }
  const transport = deps.transport ?? nodemailer.createTransport({ host: server, port: 465, secure: true, auth: { user: sender, pass: password }, pool: false,
    connectionTimeout: 30000, greetingTimeout: 30000, socketTimeout: 30000, logger: false, debug: false });
  try {
    const result = await transport.sendMail({ from: { name: '每日科技早报', address: sender }, to: recipient, envelope: { from: sender, to: [recipient] }, subject, messageId: receipt.message_id, text, html });
    receipt.status = result.accepted?.includes(recipient) ? 'smtp_accepted' : 'recipient_refused'; receipt.accepted_at = stamp(); save();
  } catch (error) {
    if (receipt.status === 'smtp_accepted') throw error; // Failed acceptance persistence must fail the task, never mask it.
    receipt.status = ['CONN', 'AUTH', 'EHLO', 'HELO', 'STARTTLS'].includes((error as any).command) ? 'failed_before_send' : 'unknown_do_not_retry'; receipt.retry_after = stamp(new Date((deps.now?.() ?? new Date()).getTime() + 60000 * receipt.attempts)); save();
  } finally { try { transport.close(); } catch { /* QUIT failures cannot invalidate saved acceptance or cause another send. */ } }
  return receipt;
}
