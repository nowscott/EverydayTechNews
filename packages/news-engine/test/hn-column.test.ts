import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {extractGenericArticle} from '../src/hn-publishers.ts';
import {fetchSource} from '../src/sources.ts';
import {select} from '../src/editor.ts';
import {digest,pyjson,readingLength} from '../src/core.ts';
import {Store} from '../src/store.ts';
import {candidates} from '../src/pool.ts';
const body='这是一个用来验证通用正文抽取的长段落，内容重复多次以便超过八百字符的准入门槛。';
const article=(extra:string)=>`<html><head>${extra}<link rel="canonical" href="https://example.com/post"></head><body><nav>导航</nav><article><h1>标题</h1>${Array.from({length:40},()=>`<p>${body}</p>`).join('')}</article></body></html>`;
test('通用正文抽取只认页面自带的发布时间',()=>{
 const a:any={url:'https://example.com/post'};
 const ok=extractGenericArticle(article('<meta property="article:published_time" content="2026-12-05T10:00:00+08:00">'),a);
 assert.equal(ok.body_probe_status,'parsed');assert.equal(ok.publication_raw,'2026-12-05T10:00:00+08:00');assert.equal(ok.publisher_host,'example.com');
 assert.match(String(ok.raw_article_html),/<p>/);assert.doesNotMatch(String(ok.raw_article_html),/<nav/);
 const ld=extractGenericArticle(article('<script type="application/ld+json">'+JSON.stringify({'@type':'Article',datePublished:'2026-12-04T02:00:00Z'})+'</script>'),a);
 assert.equal(ld.publication_raw,'2026-12-04T02:00:00Z');
 // 读不到时间、正文过短、付费墙三种都不能准入，也不允许回退到投稿时间。
 assert.equal(extractGenericArticle(article(''),a).body_probe_status,'publication_timestamp_unconfirmed');
 assert.equal(extractGenericArticle(article('<meta name="datePublished" content="2026-12-05">'),a).body_probe_status,'publication_timestamp_unconfirmed');
 const short=extractGenericArticle('<html><head><meta property="article:published_time" content="2026-12-05T10:00:00+08:00"></head><body><article><p>太短</p></article></body></html>',a);
 assert.equal(short.body_probe_status,'article_body_too_short');
 const paywall=extractGenericArticle(article('<meta property="article:published_time" content="2026-12-05T10:00:00+08:00"><div data-paywall="1"></div>'),a);
 assert.equal(paywall.body_probe_status,'restricted_content');
 const mismatch=`<html><head><meta property="article:published_time" content="2026-12-05T10:00:00+08:00"><link rel="canonical" href="https://example.com/other"></head><body><article>${Array.from({length:40},()=>`<p>${body}</p>`).join('')}</article></body></html>`;
 assert.equal(extractGenericArticle(mismatch,a).body_probe_status,'canonical_mismatch');
});
test('HN 高分投稿会做一次通用正文探测并标成 HN 精选，低分投稿仍然不抓',async()=>{
 const root=mkdtempSync(tmpdir()+'/hn-column-');let bodies=0;
 try{
  const fetcher=(async(value:any)=>{
   const u=String(value);
   if(u.endsWith('/topstories.json'))return Response.json([1,2]);
   if(u.endsWith('/newstories.json'))return Response.json([]);
   if(/\/item\/\d+\.json$/.test(u)){const id=Number(u.match(/item\/(\d+)/)![1]);
    return Response.json({id,type:'story',title:id===1?'A long read about compilers':'Small link',url:id===1?'https://example.com/post':'https://example.org/x',score:id===1?420:12,time:Math.floor(Date.now()/1000)-600});}
   bodies++;
   return new Response(article('<meta property="article:published_time" content="2026-12-05T10:00:00+08:00">'),{headers:{'Content-Type':'text/html'}});
  }) as typeof fetch;
  const {rows}=await fetchSource('hackernews',root,fetcher);
  const pick=rows.find(a=>a.url==='https://example.com/post')!;
  assert.equal(bodies,1);assert.equal(pick.column,'hn_pick');assert.equal(pick.body_probe_status,'parsed');
  assert.equal(pick.content_status,'usable_excerpt');assert.equal(pick.published_time_kind,'linked_article_publication');
  assert.equal(rows.find(a=>a.url==='https://example.org/x')!.body_probe_status,'publisher_not_allowlisted');
  // 同一地址 12 小时内不重复抓：第二轮沿用上次结论，省下的预算继续往后推进。
  // 缓存绝不能落在 feeds/ 里：那里的一切都会被 Store 当成不可变证据，改写会触发 evidence_hash_conflict。
  assert.equal(existsSync(root+'/feeds/hackernews/probes.json'),false);
  assert.equal(existsSync(root+'/transient/hn-probes.json'),true);
  const second=await fetchSource('hackernews',root,fetcher);assert.equal(bodies,1);
  assert.equal(second.rows.find(a=>a.url==='https://example.com/post')!.body_probe_status,'parsed');
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('专栏可以放宽到一周内，正刊仍只收 24 小时内的新闻',()=>{
 const make=(over:any)=>({ id:'a', content_fingerprint:'fp', title:'编译器长文复盘：寄存器分配为什么这么难', url:'https://example.com/x',
  source:'hackernews', source_name:'Hacker News', published_at:'2026-12-01T06:00:00+08:00', fetched_at:'2026-12-06T06:10:00+08:00',
  content_status:'usable_excerpt', text:'这是一段用于测试的长文正文，解释寄存器分配的约束求解与代价模型，篇幅足够通过长文门槛。'.repeat(60), ...over });
 const news=make({id:'news',content_fingerprint:'fp-news',title:'某公司发布新款路由器的配色方案',url:'https://example.org/y',
  text:'这是另一段完全不同的正文内容，用来确认旧闻过滤仍然只按二十四小时生效。'.repeat(6)});
 const [chosen,rejected]=select([make({id:'pick',content_fingerprint:'fp-pick',column:'hn_pick'}), news],'2026-12-06T06:15:00+08:00',false,20,0);
 assert.equal(chosen.length,1); assert.equal(chosen[0].id,'pick');
 assert.equal(rejected.find(r=>r.id==='news')!.reason,'old_news');
});

test('专栏只收长文：几百字的短记和小短文不算精选',()=>{
  assert.equal(readingLength('这是一篇三百字左右的中文短记'),14);
  assert.equal(readingLength('a long form engineering write-up about compilers and registers'),9);
  assert.equal(readingLength('中文混合 English words 混排'),8);
  // 英文 300 词（约两千字符）在旧口径下能过 800 字门槛，但按长文口径不够 700 词。
  const shortEssay = '<p>' + Array.from({length:12},()=> 'a '.repeat(25)).join('') + '</p>';
  const a:any={url:'https://example.com/post'};
  const head='<html><head><meta property="article:published_time" content="2026-12-05T10:00:00+08:00"><link rel="canonical" href="https://example.com/post"></head><body><article>';
  assert.equal(extractGenericArticle(head+shortEssay+'</article></body></html>',a).body_probe_status,'article_body_too_short');
  const longEssay = '<p>' + Array.from({length:40},()=> 'a '.repeat(25)).join('') + '</p>';
  assert.equal(extractGenericArticle(head+longEssay+'</article></body></html>',a).body_probe_status,'parsed');
});
test('短文的 hn_pick 在选题阶段被挡掉，不会占专栏位置',()=>{
  const root=mkdtempSync(tmpdir()+'/hn-short-');
  const store=new Store(root);
  try{
    const put=(id:string,title:string,text:string)=>{
      const a:any={ id, title, text, url:'https://example.com/'+id, source:'hackernews', source_name:'Hacker News',
        content_fingerprint:digest(text), content_status:'usable_excerpt', original_article_published_at:'2026-12-05T04:00:00+08:00',
        published_time_kind:'linked_article_publication', published_at:'2026-12-05T04:00:00+08:00', fetched_at:'2026-12-06T06:05:00+08:00', column:'hn_pick' };
      store.run('INSERT INTO articles VALUES (?,?,?)',id,'version-1',pyjson(a));
      store.run('INSERT INTO observations VALUES (?,?,?,?)',id,a.content_fingerprint,'2026-12-06T06:05:00+08:00','feed-1');
    };
    put('short','某工具发布说明：版本号与两处小改动','这是两百字左右的发布说明，只讲版本号和两处小改动，没有可读的细节。'.repeat(10));
    put('long','编译器长文复盘：寄存器分配为什么这么难','这是一篇真正的长文，逐段讲解这套工具链的设计取舍、失败复现和性能数据。'.repeat(90));
    const [chosen,rejected]=candidates(store,'2026-12-06T06:15:00+08:00');
    console.error(JSON.stringify(rejected.map((r:any)=>[r.id,r.reason])));
    assert.equal(chosen.length,1); assert.equal(chosen[0].id,'long');
    assert.equal(rejected.find(r=>r.id==='short')!.reason,'column_long_read_required');
  }finally{rmSync(root,{recursive:true,force:true});}
});
