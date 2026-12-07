import { readFileSync } from 'node:fs';
import { load } from 'cheerio/slim';
import { LONG_READ_MINIMUM, readingLength, type Row } from './core.ts';
export const hnConfig: Row = JSON.parse(readFileSync(new URL('../../../experiments/premium/hn-publishers.json', import.meta.url), 'utf8'));
export function hnPublisher(value: string): Row | null {
  try { const url = new URL(value); if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const p = hnConfig.publishers[url.hostname]; return p && p.paths.some((prefix: string) => url.pathname.startsWith(prefix)) ? p : null;
  } catch { return null; }
}
// A post's submission time is never substituted for the linked article's publication time.
export function extractHnPublisher(raw: string, a: Row): Row {
  return extractPublisherArticle(raw, a, hnPublisher(a.url));
}
export function extractPublisherArticle(raw: string, a: Row, publisher: Row | null): Row {
  if (!publisher) return { body_probe_status: 'publisher_not_allowlisted' };
  const $ = load(raw); const node = $(publisher.selector).filter((_, el) => !$(el).parents(publisher.selector).length).first();
  if ($('[class*="paywall"], [id*="paywall"], [data-paywall]').length) return { body_probe_status: 'restricted_content' };
  const canonical = $('link[rel="canonical"]').first().attr('href');
  if (canonical) {
    try { const normalized = (value: string) => { const u = new URL(value, a.url); return u.origin + u.pathname.replace(/\/+$/, ''); };
      if (normalized(canonical) !== normalized(a.url)) return { body_probe_status: 'canonical_mismatch' };
    } catch { return { body_probe_status: 'canonical_mismatch' }; }
  }
  if (!node.length) return { body_probe_status: 'article_selector_missing' };
  let date = $('meta[property="article:published_time"],meta[name="datePublished"]').first().attr('content');
  const dates: string[] = [];
  function visit(value: any) {
    if (Array.isArray(value)) { value.forEach(visit); return; } if (!value || typeof value !== 'object') return;
    if (['Article', 'NewsArticle', 'BlogPosting', 'TechArticle'].some(type => (Array.isArray(value['@type']) ? value['@type'] : [value['@type']]).includes(type))) {
      const identity = value.url ?? value.mainEntityOfPage?.['@id'];
      if ((!identity || new URL(identity, a.url).pathname.replace(/\/+$/, '') === new URL(a.url).pathname.replace(/\/+$/, '')) && typeof value.datePublished === 'string') dates.push(value.datePublished);
    }
    visit(value['@graph']);
  }
  $('script[type="application/ld+json"]').each((_, el) => { try { visit(JSON.parse($(el).text())); } catch { /* Invalid metadata cannot authorize publication. */ } });
  if (!date && new Set(dates).size === 1) date = dates[0];
  const times = node.find('time[datetime]').map((_, el) => $(el).attr('datetime')!).get();
  if (!date && new Set(times).size === 1) date = times[0];
  if ((!date || !/(?:Z|[+-]\d\d:\d\d)$/.test(date)) && publisher.feed_publication_fallback === true && a.published_time_kind === 'rss_article_publication') date = a.original_article_published_at;
  if (!date || !/(?:Z|[+-]\d\d:\d\d)$/.test(date) || !Number.isFinite(Date.parse(date))) return { body_probe_status: 'publication_timestamp_unconfirmed' };
  node.find('nav,header,footer,aside,script,style,form,[class*="related"],[class*="share"]').remove();
  return { body_probe_status: 'parsed', raw_article_html: $.html(node), publication_raw: date, publisher_host: new URL(a.url).hostname };
}

/** 通用正文抽取：只认页面自己声明的发布时间，读不到就判未确认，绝不用投稿时间或抓取时间兜底。 */
export function extractGenericArticle(raw: string, a: Row): Row {
  const $ = load(raw);
  if ($('[class*="paywall"], [id*="paywall"], [data-paywall]').length) return { body_probe_status: 'restricted_content' };
  const canonical = $('link[rel="canonical"]').first().attr('href');
  if (canonical) {
    try {
      const normalized = (value: string) => { const u = new URL(value, a.url); return u.origin + u.pathname.replace(/\/+$/, ''); };
      if (normalized(canonical) !== normalized(a.url)) return { body_probe_status: 'canonical_mismatch' };
    } catch { return { body_probe_status: 'canonical_mismatch' }; }
  }
  let date = $('meta[property="article:published_time"],meta[name="datePublished"],meta[name="pubdate"],meta[property="og:published_time"]').first().attr('content');
  const dates: string[] = []; const matched: string[] = [];
  const samePage = (identity: string) => {
    try { const u = new URL(identity, a.url); return u.origin + u.pathname.replace(/\/+$/, '') === new URL(a.url).origin + new URL(a.url).pathname.replace(/\/+$/, ''); } catch { return false; }
  };
  const visit = (value: any) => {
    if (Array.isArray(value)) { value.forEach(visit); return; } if (!value || typeof value !== 'object') return;
    const types = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
    if (['Article', 'NewsArticle', 'BlogPosting', 'TechArticle', 'Report'].some(type => types.includes(type)) && typeof value.datePublished === 'string') {
      dates.push(value.datePublished);
      const identity = value.url ?? value.mainEntityOfPage?.['@id'] ?? value['@id'];
      if (typeof identity === 'string' && samePage(identity)) matched.push(value.datePublished);
    }
    visit(value['@graph']);
  };
  $('script[type="application/ld+json"]').each((_, el) => { try { visit(JSON.parse($(el).text())); } catch { /* Unusable metadata cannot authorize publication. */ } });
  if (!date && new Set(matched).size === 1) date = matched[0];
  if (!date && new Set(dates).size === 1) date = dates[0];
  if (!date || !/(?:Z|[+-]\d\d:\d\d)$/.test(date) || !Number.isFinite(Date.parse(date))) {
    const times = $('time[datetime]').map((_, el) => $(el).attr('datetime')!).get();
    if (new Set(times).size === 1) date = times[0];
  }
  if (!date || !/(?:Z|[+-]\d\d:\d\d)$/.test(date) || !Number.isFinite(Date.parse(date))) return { body_probe_status: 'publication_timestamp_unconfirmed' };
  // 专栏只收长文：按字数/词数衡量，避免把几百字的产品页、公告、短记当成「精选」。
  const measure = (node: any) => readingLength(node.text().replace(/\s+/g, ' ').trim());
  let node: any = $('article').first(); let best = measure(node);
  $('article, main, [role="main"], .post-content, .entry-content, .article-body, #content').each((_, el) => {
    const candidate = $(el); const length = measure(candidate);
    if (length > best) { best = length; node = candidate; }
  });
  if (best < LONG_READ_MINIMUM) {
    const parents = new Map<any, number>();
    $('p').each((_, el) => { const parent = $(el).parent()[0]; if (parent) parents.set(parent, (parents.get(parent) ?? 0) + $(el).text().length); });
    for (const [el, length] of parents) if (length > best) { best = length; node = $(el); }
  }
  if (best < LONG_READ_MINIMUM) return { body_probe_status: 'article_body_too_short' };
  node.find('nav,header,footer,aside,script,style,form,[class*="related"],[class*="share"],[class*="newsletter"]').remove();
  return { body_probe_status: 'parsed', raw_article_html: $.html(node), publication_raw: date, publisher_host: new URL(a.url).hostname };
}
