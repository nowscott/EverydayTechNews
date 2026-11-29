import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limitDomains, publisherKey, publisherCapacityReached } from '../src/editorial-policy.ts';
import { duplicate, select, editionOrder } from '../src/editor.ts';
import { evaluate, preferences } from '../src/ranking.ts';
import { writingOrder } from '../src/pool.ts';

const clock = new Date('2026-10-20T05:40:00+08:00');
const domains = ['AI 模型', '开源编译器', 'GPU 芯片', '火箭', '机器人', '安全漏洞', '手机', '科技公司'];
const records = () => Array.from({length: 22}, (_, i) => ({article: {id: String(i), title: domains[i % 8] + '技术进展 ' + i,
  url: `https://publisher${i % 7}.example/${i}`, source: 'test', source_name: 'test', text: '原文说明各项技术的具体变化与限定条件。'.repeat(20),
  content_fingerprint: 'fingerprint-' + i, content_status: 'usable_excerpt', published_at: '2026-10-20T03:00:00+08:00'},
  result: {title: '中文技术进展 ' + i, summary: '公司公布技术变化，仍为有限测试。', short_summary: '公司公布技术测试。', points: [], why: ''}}));

test('prepare 30 candidates but retain 20 as the edition cap and 15 as the minimum', () => {
  assert.equal(preferences().candidate_target, 30); assert.equal(preferences().edition_maximum, 20); assert.equal(preferences().edition_minimum, 15);
  const rows = [...records(), ...records().slice(0, 8).map((r, i) => ({ ...r, article: { ...r.article, id: 'extra-' + i, url: `https://extra${i}.example/${i}` } }))];
  assert.equal(rows.length, 30); assert.equal(limitDomains(rows).length, 20);
});
test('writing order prepares a diverse publishable set before extra reserves', () => {
  const rows = [...records(), ...records().slice(0, 12).map((r, i) => ({ ...r, article: { ...r.article, id: 'extra-' + i, url: `https://extra${i}.example/${i}` } }))].map(r => r.article);
  for (let i = 0; i < 22; i++) rows[i].url = `https://www.ithome.com/${i}`;
  assert.equal(limitDomains(rows).length, 20);
  assert.ok(limitDomains(rows.slice(0, 30)).length < 20);
  assert.equal(limitDomains(writingOrder(rows).slice(0, 30)).length, 20);
  assert.equal(writingOrder(rows).length, rows.length);
});

test('IT之家 allows exactly eight overall and two leads across distinct domains, including HN links', () => {
  const rows = records();
  // Fill leads with three other publishers, then all eight remaining IT之家 slots can participate.
  for (let i = 0; i < rows.length; i++) if (i < 2 || i >= 5 && i < 14) rows[i].article.url = 'https://www.ithome.com/' + i;
  const rejected: any[] = []; const chosen = limitDomains(rows, rejected);
  assert.equal(chosen.filter(r => publisherKey(r.article) === 'ithome.com').length, 8);
  assert.equal(chosen.slice(0,5).filter(r => publisherKey(r.article) === 'ithome.com').length, 2);
  assert.ok(rejected.some(r => r.reason === 'publisher_capacity'));
  assert.equal(publisherCapacityReached({url:'https://www.ithome.com/hn'}, chosen),true);
});

test('cross-language merger reports cluster while FSD and shareholder agenda remain separate', () => {
  const a = {title:'SpaceX总裁关注特斯拉账号，合并传闻再起', url:'https://a.example', content_fingerprint:'a'};
  const b = {title:'Tesla proxy contains SpaceX merger clues', url:'https://b.example', content_fingerprint:'b'};
  assert.equal(duplicate(a,b),true);
  assert.equal(duplicate(a,{...b,title:'Tesla schedules annual shareholder meeting'}),false);
  assert.equal(duplicate(a,{...b,title:'Tesla Japan still targets FSD launch in 2026'}),false);
  assert.equal(duplicate({title:'软件安全漏洞修复'}, {title:'SpaceX火箭发射'}),false);
  const source = records()[0].article;
  const [chosen] = select([{...source,...a,id:'weak',text:'短原文'}, {...source,...b,id:'strong',text:'详尽证据。'.repeat(1200),fetched_at:clock.toISOString()},
    ].map(a => ({...a,fetched_at:clock.toISOString()})),clock.toISOString(),true);
  assert.equal(chosen.length,1); assert.equal(chosen[0].id,'strong');
});

test('interest remains while trivia, local chargers and routine RC rank below substantive news', () => {
  const a = records()[0].article;
  const score = (title: string) => evaluate({...a,title},clock.toISOString(),preferences());
  assert.ok(score('Tesla FSD 正式上线').score > score('Tesla opens new Supercharger site').score);
  assert.ok(score('Tesla FSD 正式上线').score > score('Tesla Roadster banana stopwatch').score);
  assert.ok(score('Apple 发布重要安全修复').score > score('Apple releases iOS 27.2 RC').score);
  assert.equal(score('Tesla Roadster banana stopwatch').breakdown.interest_bonus,12);
});


test('edition order puts the highest news value first and breaks ties by newer publication', () => {
  const rows = records(); const cutoff = '2026-10-20T06:15:00+08:00';
  const ordered = editionOrder(rows, cutoff);
  const scores = ordered.map(r => evaluate(r.article as any, cutoff, preferences()).score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
  assert.equal(ordered.length, rows.length);
  // 同分时更新时间在前，再按 id 兜底，保证每次冻结得到同一顺序。
  const tied = rows.slice(0, 3); for (const r of tied) r.article.published_at = '2026-10-20T03:00:00+08:00';
  const same = editionOrder(tied, cutoff).map(r => r.article.id);
  assert.deepEqual(same, editionOrder(tied.slice().reverse(), cutoff).map(r => r.article.id));
});
