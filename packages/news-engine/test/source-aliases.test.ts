import {test} from 'node:test';
import assert from 'node:assert/strict';
import {aliasHost,parseFeed} from '../src/sources.ts';
import {publisherKey} from '../src/editorial-policy.ts';
test('github 迁移到 blog.github.com 后仍按同一身份入库',()=>{
 assert.equal(aliasHost('https://blog.github.com/ai-and-ml/github-copilot/x'),'https://github.blog/ai-and-ml/github-copilot/x');
 assert.equal(aliasHost('https://github.blog/news/x'),'https://github.blog/news/x');
 const feed='<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>GitHub Blog</title><item><title>Introducing autonomous coding agent</title><link>https://blog.github.com/ai-and-ml/github-copilot/x/</link><pubDate>Wed, 02 Dec 2026 18:30:34 +0000</pubDate><description>Agent 发布说明。</description></item></channel></rss>';
 const rows=parseFeed(feed,'github','2026-12-04T11:30:00+08:00');
 assert.equal(rows.length,1,'别名域名不能被白名单挡掉');
 assert.match(rows[0].url,/^https:\/\/github\.blog\//);assert.equal(publisherKey(rows[0]),'github.blog');
});
