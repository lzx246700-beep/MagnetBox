'use strict';

/**
 * MagnetBox 检索执行层（CommonJS）
 *
 * 在 adapters.js 之上提供：
 *  - searchSources：启用源并发检索（上限 6），聚合、排序、去重
 *  - fetchItemDetail：web_rule 条目按需补全详情
 *  - testSource：单源一键体检
 */

const {
  normalizeSource,
  searchWebRule,
  fetchWebRuleDetail,
  fetchDiscoverFeed,
  checkTmeChannel,
  searchTmeWeb,
  searchRss,
} = require('./adapters');

const DEFAULT_CONCURRENCY = 6;
const MAX_CONCURRENCY = 6;

function toPositiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * 固定并发上限的任务池，worker 必须自行兜底异常。
 * @param {any[]} list
 * @param {number} limit
 * @param {(entry:any, index:number)=>Promise<any>} worker
 * @returns {Promise<any[]>}
 */
async function mapPool(list, limit, worker) {
  const results = new Array(list.length);
  if (!list.length) return results;

  let cursor = 0;
  const size = Math.min(Math.max(1, limit), list.length);

  const runners = Array.from({ length: size }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(list[index], index);
    }
  });

  await Promise.all(runners);
  return results;
}

function normalizeQueryText(value) {
  return String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function hasMedia(item) {
  if (!item) return false;
  if (Array.isArray(item.magnets) && item.magnets.length) return true;
  if (Array.isArray(item.streams) && item.streams.length) return true;
  return typeof item.mediaStatus === 'string' && item.mediaStatus.startsWith('playable');
}

/**
 * 编号 / 标题匹配度：整句命中记 1，分词命中按比例折算。
 */
function relevanceScore(item, queryText, queryTokens) {
  if (!queryText) return 0;

  const title = normalizeQueryText(item && item.title);
  const codes = Array.isArray(item && item.codes)
    ? item.codes.map((code) => normalizeQueryText(code))
    : [];

  if (queryTokens.length === 1) {
    const token = queryTokens[0];
    if (codes.includes(token)) return 1;
    if (title.includes(token)) return 1;
  }

  let score = title.includes(queryText) ? 1 : 0;
  if (score) return score;

  if (!queryTokens.length) return 0;
  let hits = 0;
  for (const token of queryTokens) {
    if (title.includes(token) || codes.includes(token)) hits += 1;
  }
  return hits / queryTokens.length;
}

function itemScore(item, queryText, queryTokens) {
  const media = hasMedia(item) ? 1 : 0;
  const relevance = relevanceScore(item, queryText, queryTokens);
  return media * 100 + relevance * 10;
}

function compareItems(a, b) {
  if (b.score !== a.score) return b.score - a.score;

  const dateA = String(a.item.date || '');
  const dateB = String(b.item.date || '');
  if (dateA !== dateB) return dateB.localeCompare(dateA);

  const idA = String(a.item.id || '');
  const idB = String(b.item.id || '');
  return idA.localeCompare(idB);
}

function dedupeByKey(list) {
  const seen = new Set();
  const output = [];
  for (const entry of list) {
    const key = entry && (entry.hash || entry.uri);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    output.push(entry);
  }
  return output;
}

/**
 * 合并两个条目的媒体资源（去重，保留原条目其它字段）。
 */
function mergeItem(target, incoming) {
  const magnets = dedupeByKey([...(target.magnets || []), ...(incoming.magnets || [])]);

  const streams = [];
  for (const url of [...(target.streams || []), ...(incoming.streams || [])]) {
    if (url && !streams.includes(url)) streams.push(url);
  }

  const externalLinks = [];
  const seenLinks = new Set();
  for (const link of [...(target.externalLinks || []), ...(incoming.externalLinks || [])]) {
    const url = link && link.url;
    if (!url || seenLinks.has(url)) continue;
    seenLinks.add(url);
    externalLinks.push(link);
  }

  const codes = [];
  for (const code of [...(target.codes || []), ...(incoming.codes || [])]) {
    if (code && !codes.includes(code)) codes.push(code);
  }

  target.magnets = magnets;
  target.streams = streams;
  target.externalLinks = externalLinks;
  target.codes = codes;
  if (!target.size && incoming.size) target.size = incoming.size;
  if (!target.date && incoming.date) target.date = incoming.date;
  if (!target.cover && incoming.cover) target.cover = incoming.cover;
  if (!target.title && incoming.title) target.title = incoming.title;
  return target;
}

/**
 * 条目去重键：有磁力按磁力 hash，否则按规范化标题。
 */
function itemKeys(item) {
  const hashes = [];
  for (const magnet of (item && item.magnets) || []) {
    const hash = magnet && magnet.hash ? String(magnet.hash).toLowerCase() : '';
    if (hash) hashes.push(`magnet:${hash}`);
  }
  if (hashes.length) return hashes;

  const title = normalizeQueryText(item && item.title);
  return title ? [`title:${title}`] : [];
}

function sortAndDedupe(items, query) {
  const queryText = normalizeQueryText(query);
  const queryTokens = queryText ? queryText.split(' ').filter(Boolean) : [];

  const ranked = items.map((item) => ({
    item,
    score: itemScore(item, queryText, queryTokens),
  }));
  ranked.sort(compareItems);

  const kept = [];
  const keyIndex = new Map();

  for (const entry of ranked) {
    const keys = itemKeys(entry.item);
    const hitIndex = keys
      .map((key) => keyIndex.get(key))
      .find((index) => index !== undefined);

    if (hitIndex !== undefined) {
      mergeItem(kept[hitIndex], entry.item);
      for (const key of keys) {
        if (!keyIndex.has(key)) keyIndex.set(key, hitIndex);
      }
      continue;
    }

    const index = kept.length;
    kept.push(entry.item);
    for (const key of keys) keyIndex.set(key, index);
  }

  return kept;
}

async function runSearch(source, query, opts) {
  const startedAt = Date.now();
  const baseReport = {
    id: String(source && source.id ? source.id : ''),
    name: String(source && source.name ? source.name : ''),
    type: String(source && source.type ? source.type : ''),
  };

  try {
    const src = normalizeSource(source);
    baseReport.id = src.id;
    baseReport.name = src.name;
    baseReport.type = src.type;

    let items = [];
    if (src.type === 'web_rule') {
      items = await searchWebRule(src, query, opts);
    } else if (src.type === 'tme_web') {
      items = await searchTmeWeb(src, query, opts);
    } else if (src.type === 'rss') {
      items = await searchRss(src, query, opts);
    } else {
      throw new Error(`不支持的数据源类型：${src.type}`);
    }

    const list = Array.isArray(items) ? items : [];
    return {
      report: Object.assign(baseReport, {
        ok: true,
        count: list.length,
        error: '',
        durationMs: Date.now() - startedAt,
      }),
      items: list,
    };
  } catch (err) {
    return {
      report: Object.assign(baseReport, {
        ok: false,
        count: 0,
        error: err && err.message ? err.message : String(err),
        durationMs: Date.now() - startedAt,
      }),
      items: [],
    };
  }
}

/**
 * 并发检索所有 enabled 源。
 * @param {object[]} sources
 * @param {string} query
 * @param {object} [opts]
 * @param {number} [opts.concurrency=6]
 * @returns {Promise<{query:string, sourceReports:object[], items:object[]}>}
 */
async function searchSources(sources, query, opts = {}) {
  const list = Array.isArray(sources) ? sources : [];
  const options = opts && typeof opts === 'object' ? opts : {};
  const concurrency = Math.min(
    toPositiveInt(options.concurrency, DEFAULT_CONCURRENCY),
    MAX_CONCURRENCY
  );

  const enabled = list.filter((source) => source && source.enabled !== false);
  const settled = await mapPool(enabled, concurrency, (source) =>
    runSearch(source, query, options)
  );

  const sourceReports = settled.map((entry) => entry.report);
  const items = settled.reduce(
    (all, entry) => all.concat(entry.items || []),
    []
  );

  // 任一 web_rule 源带 {page} 且本次命中 >= 10 条，即提示可能还有下一页。
  const hasMore = settled.some((entry, index) => {
    const source = enabled[index] || {};
    const type = String(source.type || '').toLowerCase();
    if (type !== 'web_rule') return false;
    const searchUrl = String(
      source.searchUrl || source.search_url || source.url || ''
    );
    if (!searchUrl.includes('{page}')) return false;
    return (entry.items || []).length >= 10;
  });

  return {
    query: query == null ? '' : String(query),
    sourceReports,
    items: sortAndDedupe(items, query),
    hasMore,
  };
}

/**
 * web_rule 条目按需拉取详情并合并媒体资源。
 * @param {object} source
 * @param {object} item
 * @param {object} [opts]
 * @param {boolean} [opts.forceDetail=false]
 * @returns {Promise<object>}
 */
async function fetchItemDetail(source, item, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const base = item && typeof item === 'object' ? item : {};

  let src;
  try {
    src = normalizeSource(source);
  } catch (err) {
    return Object.assign({}, base, { needsDetail: false });
  }

  if (src.type !== 'web_rule') {
    return Object.assign({}, base);
  }

  const detailUrl = String(base.detailUrl || '').trim();
  const hasGallery = Boolean(
    src.detail &&
      Array.isArray(src.detail.gallerySelector) &&
      src.detail.gallerySelector.length
  );
  const hasActorsSelector = Boolean(
    src.detail &&
      Array.isArray(src.detail.actorsSelector) &&
      src.detail.actorsSelector.length
  );
  const needsFetch =
    Boolean(detailUrl) &&
    (options.forceDetail === true ||
      base.needsDetail === true ||
      !(base.magnets || []).length ||
      (hasGallery && !(base.previews || []).length) ||
      (hasActorsSelector && !(Array.isArray(base.actors) ? base.actors.length : 0)));

  if (!needsFetch) {
    return Object.assign({}, base, { needsDetail: false });
  }

  const detail = await fetchWebRuleDetail(src, detailUrl, options);

  const merged = Object.assign({}, base, {
    actors: (() => {
      const actors = [];
      const seen = new Set();
      for (const raw of [...(base.actors || []), ...(detail.actors || [])]) {
        const name = typeof raw === 'string' ? raw.trim() : '';
        if (!name || seen.has(name)) continue;
        seen.add(name);
        actors.push(name);
      }
      return actors;
    })(),
    cover: detail.cover || base.cover || '',
    meta:
      String(detail.meta || '').length > String(base.meta || '').length
        ? detail.meta
        : base.meta || '',
    magnets: dedupeByKey([...(base.magnets || []), ...(detail.magnets || [])]),
    streams: (() => {
      const streams = [];
      for (const url of [...(base.streams || []), ...(detail.streams || [])]) {
        if (url && !streams.includes(url)) streams.push(url);
      }
      return streams;
    })(),
    externalLinks: (() => {
      const links = [];
      const seen = new Set();
      for (const link of [...(base.externalLinks || []), ...(detail.externalLinks || [])]) {
        const url = link && link.url;
        if (!url || seen.has(url)) continue;
        seen.add(url);
        links.push(link);
      }
      return links;
    })(),
    previews: (() => {
      const previews = [];
      const seen = new Set();
      for (const entry of [...(base.previews || []), ...(detail.previews || [])]) {
        const url = entry && entry.url;
        if (!url || seen.has(url)) continue;
        seen.add(url);
        previews.push(entry);
      }
      return previews;
    })(),
    codes: (() => {
      const codes = [];
      for (const code of [...(base.codes || []), ...(detail.codes || [])]) {
        if (code && !codes.includes(code)) codes.push(code);
      }
      return codes;
    })(),
    size: base.size || detail.size || '',
    date: base.date || detail.date || '',
    title: base.title || detail.title || '',
    needsDetail: false,
  });

  return merged;
}

/**
 * 列出所有启用 web_rule 源中的 discover 榜单。
 * @param {object[]} sources
 * @returns {{sourceId:string, sourceName:string, id:string, label:string, hasPaging:boolean}[]}
 */
function listDiscoverFeeds(sources) {
  const list = Array.isArray(sources) ? sources : [];
  const feeds = [];

  for (const raw of list) {
    if (!raw || raw.enabled === false) continue;
    if (String(raw.type || '').toLowerCase() !== 'web_rule') continue;

    let src;
    try {
      src = normalizeSource(raw);
    } catch (_err) {
      continue;
    }
    if (src.type !== 'web_rule') continue;

    for (const feed of src.discover || []) {
      if (!feed) continue;
      const hasQueries = Array.isArray(feed.queries) && feed.queries.length > 0;
      feeds.push({
        sourceId: src.id,
        sourceName: src.name,
        id: feed.id,
        label: feed.label,
        // 多关键词精选一屏展示，不再分页。
        hasPaging: hasQueries ? false : String(feed.url || '').includes('{page}'),
      });
    }
  }

  return feeds;
}

/**
 * 按 sourceId + feedId 拉取某个 discover 榜单。
 * @param {object[]} sources
 * @param {{sourceId?:string, feedId?:string, page?:number, maxPages?:number}} payload
 * @param {object} [opts]
 * @returns {Promise<{sourceId:string, feedId:string, items:object[], hasMore:boolean}>}
 */
async function fetchDiscover(sources, payload, opts = {}) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const sourceId = String(data.sourceId == null ? '' : data.sourceId);
  const feedId = String(data.feedId == null ? '' : data.feedId);

  const list = Array.isArray(sources) ? sources : [];
  const raw = list.find((source) => String(source && source.id) === sourceId);
  if (!raw) throw new Error(`未找到数据源：${sourceId || '(空)'}`);

  const src = normalizeSource(raw);

  const feedOpts = Object.assign({}, opts && typeof opts === 'object' ? opts : {});
  if (Number.isFinite(data.page)) feedOpts.page = data.page;
  if (Number.isFinite(data.maxPages)) feedOpts.maxPages = data.maxPages;

  const items = await fetchDiscoverFeed(src, feedId, feedOpts);

  const feed = (src.discover || []).find((entry) => entry.id === feedId);
  const hasQueries = Boolean(
    feed && Array.isArray(feed.queries) && feed.queries.length > 0
  );
  const hasMore = Boolean(
    feed &&
      !hasQueries &&
      String(feed.url || '').includes('{page}') &&
      items.length >= 10
  );

  return { sourceId, feedId, items, hasMore };
}

function countMagnetHashes(items) {
  const seen = new Set();
  for (const item of items || []) {
    for (const magnet of (item && item.magnets) || []) {
      if (magnet && magnet.hash) seen.add(String(magnet.hash).toLowerCase());
    }
  }
  return seen.size;
}

function finishTest(payload, startedAt) {
  return Object.assign(
    {
      ok: false,
      status: 'error',
      sampleCount: 0,
      magnetCount: 0,
      message: '',
    },
    payload,
    { durationMs: Date.now() - startedAt }
  );
}

/**
 * 单源一键体检。
 * @param {object} source
 * @param {string} [sampleQuery='test']
 * @param {object} [opts]
 * @returns {Promise<{ok:boolean,status:string,sampleCount:number,magnetCount:number,message:string,durationMs:number}>}
 */
async function testSource(source, sampleQuery = 'test', opts = {}) {
  const startedAt = Date.now();
  const options = opts && typeof opts === 'object' ? opts : {};
  const query = sampleQuery == null ? '' : String(sampleQuery);

  let src;
  try {
    src = normalizeSource(source);
  } catch (err) {
    return finishTest(
      {
        status: 'invalid',
        message: err && err.message ? err.message : String(err),
      },
      startedAt
    );
  }

  if (src.type === 'web_rule') {
    try {
      const items = await searchWebRule(src, query, options);
      const sampleCount = items.length;
      const magnetCount = countMagnetHashes(items);
      return finishTest(
        {
          ok: true,
          status: sampleCount ? 'ok' : 'empty',
          sampleCount,
          magnetCount,
          message: sampleCount
            ? `列表页可解析，共 ${sampleCount} 条，含 ${magnetCount} 个磁力`
            : '列表页可访问，但没有解析到条目',
        },
        startedAt
      );
    } catch (err) {
      return finishTest(
        { message: err && err.message ? err.message : String(err) },
        startedAt
      );
    }
  }

  if (src.type === 'tme_web') {
    const checks = await Promise.all(
      src.channels.map((channel) =>
        checkTmeChannel(channel, Object.assign({}, options, { query }))
      )
    );

    let sampleCount = 0;
    let status = 'error';
    for (const check of checks) {
      sampleCount += Number(check.messageCount) || 0;
      if (check.status === 'ok') status = 'ok';
      else if (check.status === 'empty' && status !== 'ok') status = 'empty';
      else if (check.status === 'restricted' && status === 'error') status = 'restricted';
      else if (check.status === 'not_found' && status === 'error') status = 'not_found';
    }

    let magnetCount = 0;
    if (status === 'ok' || status === 'empty') {
      try {
        const items = await searchTmeWeb(src, query, options);
        sampleCount = items.length || sampleCount;
        magnetCount = countMagnetHashes(items);
      } catch (_err) {
        // 体检已完成，磁力统计失败不影响状态
      }
    }

    const ok = status === 'ok' || status === 'empty';
    return finishTest(
      {
        ok,
        status,
        sampleCount,
        magnetCount,
        message: checks
          .map((check) => `${check.channel}: ${check.message || check.status}`)
          .join('；'),
      },
      startedAt
    );
  }

  try {
    const items = await searchRss(src, '', options);
    const sampleCount = items.length;
    const magnetCount = countMagnetHashes(items);
    return finishTest(
      {
        ok: true,
        status: sampleCount ? 'ok' : 'empty',
        sampleCount,
        magnetCount,
        message: sampleCount
          ? `RSS 可解析，共 ${sampleCount} 条，含 ${magnetCount} 个磁力`
          : 'RSS 可访问，但没有解析到条目',
      },
      startedAt
    );
  } catch (err) {
    return finishTest(
      { message: err && err.message ? err.message : String(err) },
      startedAt
    );
  }
}

module.exports = {
  searchSources,
  fetchItemDetail,
  listDiscoverFeeds,
  fetchDiscover,
  testSource,
};
