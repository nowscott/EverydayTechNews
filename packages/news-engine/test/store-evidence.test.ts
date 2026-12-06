import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Store} from '../src/store.ts';
// 2.7.52 事故回归：可变缓存写进 feeds/ 后，同一路径改写会抛 evidence_hash_conflict，
// 让每轮 tick 在收尾 checkpoint 崩掉、并连带卡死所有新版本部署。
test('feeds 抓取缓存允许覆盖，刊发证据仍然不可变并报出具体路径',()=>{
  const root=mkdtempSync(tmpdir()+'/evidence-');
  try{
    const store=new Store(root);
    store.putBulk('raw/feeds/hackernews/probes.json',Buffer.from('{"a":1}'));
    store.putBulk('raw/feeds/hackernews/probes.json',Buffer.from('{"a":2}'));
    assert.equal(readFileSync(root+'/transient/raw/feeds/hackernews/probes.json','utf8'),'{"a":2}');
    store.putBulk('responses/1.json',Buffer.from('{"x":1}'));
    assert.throws(()=>store.putBulk('responses/1.json',Buffer.from('{"x":2}')),/evidence_hash_conflict:responses\/1\.json/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
