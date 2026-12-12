'use strict';

/**
 * MagnetBox 数据源适配层（CommonJS）
 *
 * 支持三类公开数据源：
 *  - web_rule：可配置的网页规则（列表 + 详情）
 *  - tme_web ：Telegram 频道网页预览（t.me/s/<channel>）
 *  - rss     ：RSS 2.0 / Atom
 *
 * 仅依赖 http.js 与 extract.js，不内置任何站点地址。
 */

const cheerio = require('cheerio');
const { fetchText, resolveRelativeUrl, validateHttpUrl } = require('./http');
const {
  extractMagnets,
  extractCodes,
  extractStreams,
  extractExternalLinks,
} = require('./extract');

const SOURCE_TYPES = new Set(['web_rule', 'tme_web', 'rss']);
const TME_CHANNEL_RE = /^[A-Za-z0-9_]{4,64}$/;

const MAX_DISCOVER_QUERIES = 30;
const MAX_PER_QUERY = 5;
const MAX_QUERY_CONCURRENCY = 6;
const MAX_DISCOVERED_MIRRORS = 10;

/**
 * 主站 origin -> 最近一次成功响应的镜像 origin。
 * 仅记录进程内的健康镜像，用于下次请求优先命中，避免重复等待主站失败。
 * @type {Map<string, string>}
 */
const preferredOriginMap = new Map();

/**
 * 清空镜像记忆（供测试或配置变更后调用）。
 */
function clearPreferredOrigins() {
  preferredOriginMap.clear();
}

const TME_SENSITIVE_RE =
  /cannot be displayed|can't be displayed|sensitive content|this (?:channel|group|bot) (?:is )?(?:unavailable|restricted)/i;
const TME_NOT_FOUND_RE =
  /channel (?:not found|doesn't exist|is unavailable)|this (?:channel|group) (?:does not exist|doesn't exist)|频道不存在/i;
const TME_TOO_BIG_RE =
  /MEDIA IS TOO BIG|media is too big|too big to (?:be )?(?:display|shown|preview)|file is too big|文件过大/i;

const DATE_RE = /(20\d{2})[-/.年]\s*(\d{1,2})[-/.月]\s*(\d{1,2})\s*日?/;
const SIZE_RE = /(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|KB|GiB|MiB|KiB)\b/i;
const SIZE_UNIT_MAP = {
  TB: 'TB',
  GB: 'GB',
  MB: 'MB',
  KB: 'KB',
  GIB: 'GB',
  MIB: 'MB',
  KIB: 'KB',
};

/* ------------------------------------------------------------------ */
/* 通用小工具                                                          */
/* ------------------------------------------------------------------ */

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function cleanText(value) {
  return String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
}

function findSize(text) {
  const match = SIZE_RE.exec(String(text || ''));
  if (!match) return '';
  const unit = SIZE_UNIT_MAP[match[2].toUpperCase()] || match[2].toUpperCase();
  return `${match[1].replace(',', '.')}${unit}`;
}

function findDateText(text) {
  const match = DATE_RE.exec(String(text || ''));
  if (!match) return '';
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return '';
  return `${match[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function normalizeDate(raw) {
  const value = cleanText(raw);
  if (!value) return '';

  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(value)) {
    const hit = findDateText(value);
    if (hit) return hit;
  }

  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) {
    const date = new Date(parsed);
    if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  }

  return findDateText(value);
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unitIndex = 0;
  let size = bytes;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  const rounded = Math.round(size * 10) / 10;
  return `${rounded}${units[unitIndex]}`;
}

function dedupeMagnets(list) {
  const seen = new Set();
  const output = [];
  for (const magnet of list || []) {
    const key = (magnet && (magnet.hash || magnet.uri)) || '';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    output.push(magnet);
  }
  return output;
}

/**
 * 解析选择器配置：'selector' | 'selector@attr' | 'selector@attr1||attr2'
 * @param {string} spec
 * @returns {{selector:string, attrs:string[]}|null}
 */
function parseSelectorSpec(spec) {
  if (typeof spec !== 'string') return null;
  const raw = spec.trim();
  if (!raw) return null;

  const at = raw.lastIndexOf('@');
  if (at > 0) {
    const attrs = raw
      .slice(at + 1)
      .split('||')
      .map((item) => item.trim())
      .filter(Boolean);
    if (attrs.length) {
      const selector = raw.slice(0, at).trim();
      if (selector) return { selector, attrs };
    }
  }

  return { selector: raw, attrs: [] };
}

/**
 * 读取单个字段：无 @attr 时取文本，有 @attr 时按顺序取首个非空属性。
 * @param {object} $ cheerio 实例
 * @param {object|null} ctx 限定范围的选择集
 * @param {string} spec 选择器配置
 * @returns {string}
 */
function readSpecText($, ctx, spec) {
  const parsed = parseSelectorSpec(spec);
  if (!parsed) return '';

  let selection;
  try {
    selection = ctx ? ctx.find(parsed.selector) : $(parsed.selector);
  } catch (_err) {
    return '';
  }
  if (!selection || !selection.length) return '';

  const node = selection.first();
  if (!parsed.attrs.length) return cleanText(node.text());

  for (const attr of parsed.attrs) {
    const value = node.attr(attr);
    if (value != null && String(value).trim()) return String(value).trim();
  }
  return '';
}

/**
 * 收集一个选择器配置命中的全部候选字符串（属性 / href / 文本）。
 */
function collectSpecValues($, root, spec) {
  const parsed = parseSelectorSpec(spec);
  if (!parsed) return [];

  let selection;
  try {
    selection = root ? root.find(parsed.selector) : $(parsed.selector);
  } catch (_err) {
    return [];
  }
  if (!selection || !selection.length) return [];

  const values = [];
  selection.each((_index, el) => {
    const node = $(el);
    if (parsed.attrs.length) {
      for (const attr of parsed.attrs) {
        const value = node.attr(attr);
        if (value != null && String(value).trim()) values.push(String(value).trim());
      }
    }
    const href = node.attr('href');
    if (href) values.push(href);
    const text = cleanText(node.text());
    if (text) values.push(text);
  });
  return values;
}

/**
 * 从 style="background-image:url('...')" 中取出图片地址。
 */
function extractBackgroundUrl(style) {
  const match = /background-image\s*:\s*url\((['"]?)(.*?)\1\)/i.exec(
    String(style || '')
  );
  return match ? match[2].trim() : '';
}

/**
 * 统一条目结构。
 */
function makeItem(partial) {
  const data = partial || {};
  return {
    id: String(data.id || ''),
    sourceId: String(data.sourceId || ''),
    sourceName: String(data.sourceName || ''),
    sourceType: String(data.sourceType || ''),
    title: String(data.title || ''),
    codes: Array.isArray(data.codes) ? data.codes : [],
    actors: Array.isArray(data.actors) ? data.actors : [],
    cover: String(data.cover || ''),
    meta: String(data.meta || ''),
    date: String(data.date || ''),
    size: String(data.size || ''),
    duration: String(data.duration || ''),
    detailUrl: String(data.detailUrl || ''),
    msgUrl: String(data.msgUrl || ''),
    magnets: Array.isArray(data.magnets) ? data.magnets : [],
    streams: Array.isArray(data.streams) ? data.streams : [],
    externalLinks: Array.isArray(data.externalLinks) ? data.externalLinks : [],
    previews: Array.isArray(data.previews) ? data.previews : [],
    mediaStatus: data.mediaStatus || null,
    needsDetail: Boolean(data.needsDetail),
  };
}

function fetchOptions(opts) {
  const source = opts && typeof opts === 'object' ? opts : {};
  const result = {};
  if (typeof source.fetchImpl === 'function') result.fetchImpl = source.fetchImpl;
  if (Number.isFinite(source.timeoutMs)) result.timeoutMs = source.timeoutMs;
  if (Number.isFinite(source.maxBytes)) result.maxBytes = source.maxBytes;
  if (source.headers && typeof source.headers === 'object') result.headers = source.headers;
  if (source.userAgent) result.userAgent = source.userAgent;
  return result;
}

/**
 * 归一化镜像地址：接受字符串 / 数组，逐项校验 http(s) 后截取 origin 并去重。
 * 非法项直接忽略，保证单个坏配置不影响整体。
 * @param {string|string[]} raw
 * @returns {string[]}
 */
function normalizeMirrors(raw) {
  const origins = [];
  for (const entry of asArray(raw)) {
    const text = cleanText(entry);
    if (!text) continue;
    let origin = '';
    try {
      origin = new URL(validateHttpUrl(text)).origin;
    } catch (_err) {
      continue;
    }
    if (origin && !origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

/**
 * 提取 URL 的 origin（协议 + 主机），非法返回空串。
 * @param {string} raw
 * @returns {string}
 */
function urlOrigin(raw) {
  try {
    return new URL(validateHttpUrl(raw)).origin;
  } catch (_err) {
    return '';
  }
}

/**
 * 归一化列表选择规则（主列表与 discover 子规则共用）。
 * @param {object} listRaw
 * @param {string} [fallbackItem]
 * @returns {object}
 */
function normalizeListRule(listRaw, fallbackItem) {
  const rule = listRaw && typeof listRaw === 'object' ? listRaw : {};
  return {
    item: cleanText(rule.item || fallbackItem),
    title: cleanText(rule.title),
    detailUrl: cleanText(rule.detailUrl),
    cover: cleanText(rule.cover),
    meta: cleanText(rule.meta),
    date: cleanText(rule.date),
    size: cleanText(rule.size),
    magnet: cleanText(rule.magnet || rule.magnetSelector),
  };
}

/**
 * 归一化 discover 榜单配置：
 * 每项 { id, label, url, list?, queries, perQuery }。
 * url 允许包含 {page} / {q} 占位符；list 缺省为 null（由调用方继承当前源列表规则）。
 * 带 queries 的条目可以省略 url，此时继承源 searchUrl（由调用方传入 fallbackUrl）。
 * @param {any} raw
 * @param {string} [fallbackUrl]
 * @returns {object[]}
 */
function normalizeDiscoverEntries(raw, fallbackUrl) {
  const entries = [];
  let index = 0;
  for (const item of asArray(raw)) {
    index += 1;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;

    const queries = [];
    for (const entry of asArray(item.queries)) {
      const text = cleanText(entry);
      if (!text || queries.includes(text)) continue;
      queries.push(text);
      if (queries.length >= MAX_DISCOVER_QUERIES) break;
    }

    let url = cleanText(item.url);
    if (!url && queries.length) url = cleanText(fallbackUrl);
    if (!url) continue;

    // {page} / {q} 占位符在真实请求前会被替换，校验时用固定值占位。
    try {
      validateHttpUrl(url.split('{page}').join('1').split('{q}').join('q'));
    } catch (_err) {
      continue;
    }

    const id = cleanText(item.id) || String(index);
    const label = cleanText(item.label) || id;
    let list = null;
    if (item.list && typeof item.list === 'object' && !Array.isArray(item.list)) {
      list = normalizeListRule(item.list);
    }

    const perQueryRaw = Number(item.perQuery);
    const perQuery = Number.isFinite(perQueryRaw)
      ? Math.min(MAX_PER_QUERY, Math.max(1, Math.floor(perQueryRaw)))
      : 1;

    // 标题过滤正则：非法正则忽略（视为未设置），合法时统一用不区分大小写匹配。
    let excludeTitlePattern = cleanText(item.excludeTitlePattern);
    if (excludeTitlePattern) {
      try {
        new RegExp(excludeTitlePattern, 'i');
      } catch (_err) {
        excludeTitlePattern = '';
      }
    }

    // 单人 / 少人作品限制：0 表示不限制，其余收敛到 1~10。
    const maxActorsRaw = Number(item.maxActors);
    const maxActors = Number.isFinite(maxActorsRaw)
      ? Math.min(10, Math.max(0, Math.floor(maxActorsRaw)))
      : 0;

    const pickMode =
      cleanText(item.pickMode).toLowerCase() === 'weekly' ? 'weekly' : 'latest';

    entries.push({
      id,
      label,
      url,
      list,
      queries,
      perQuery,
      excludeTitlePattern,
      maxActors,
      pickMode,
    });
  }
  return entries;
}

/* ------------------------------------------------------------------ */
/* 源规范化与源包校验                                                   */
/* ------------------------------------------------------------------ */

/**
 * 清洗 Telegram 频道名，支持 @name / t.me/name / t.me/s/name / 完整 URL。
 * @param {string|object} raw
 * @returns {{name:string, url:string, msgBaseUrl:string}}
 */
function normalizeTmeChannel(raw) {
  let value = '';
  if (raw && typeof raw === 'object') {
    value = raw.name || raw.channel || raw.url || raw.value || '';
  } else {
    value = raw;
  }

  let text = cleanText(value);
  if (!text) throw new Error('Telegram 频道名不能为空');

  text = text.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
  text = text.replace(/^(?:telegram\.me|t\.me)\//i, '');
  text = text.replace(/^s\//i, '');
  text = text.replace(/^@/, '');
  text = text.split(/[?#/]/)[0].trim();

  if (!TME_CHANNEL_RE.test(text)) {
    throw new Error(
      `非法 Telegram 频道名：${text || '(空)'}（需为 4-64 位字母、数字或下划线）`
    );
  }

  return {
    name: text,
    url: `https://t.me/s/${text}`,
    msgBaseUrl: `https://t.me/${text}`,
  };
}

/**
 * 规范化单个数据源配置。
 * @param {object} raw
 * @returns {object}
 */
function normalizeSource(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('数据源必须是对象');
  }

  const type = cleanText(raw.type).toLowerCase();
  if (!SOURCE_TYPES.has(type)) {
    throw new Error(`不支持的数据源类型：${type || '(空)'}`);
  }

  const id = cleanText(raw.id) || cleanText(raw.name) || type;
  const name = cleanText(raw.name) || id;
  const enabled = raw.enabled !== false;

  if (type === 'web_rule') {
    const searchUrl = cleanText(raw.searchUrl || raw.search_url || raw.url);
    if (!searchUrl || !/^https?:\/\//i.test(searchUrl)) {
      throw new Error(`web_rule 数据源缺少合法的 searchUrl：${id}`);
    }

    const listRaw = raw.list && typeof raw.list === 'object' ? raw.list : {};
    const list = normalizeListRule(listRaw, raw.item);
    if (!list.item) {
      throw new Error(`web_rule 数据源缺少 list.item 选择器：${id}`);
    }

    const detailRaw = raw.detail && typeof raw.detail === 'object' ? raw.detail : {};
    const regexFields = {};
    for (const key of ['magnetRegex', 'streamRegex']) {
      const value = cleanText(detailRaw[key]);
      if (value) {
        try {
          new RegExp(value, 'gi');
        } catch (err) {
          throw new Error(`detail.${key} 不是合法正则：${err.message}`);
        }
      }
      regexFields[key] = value;
    }

    const mirrorPattern = cleanText(raw.mirrorPattern);
    if (mirrorPattern) {
      try {
        new RegExp(mirrorPattern, 'i');
      } catch (err) {
        throw new Error(`mirrorPattern 不是合法正则：${err.message}`);
      }
    }

    return {
      id,
      name,
      type,
      enabled,
      pageParam: cleanText(raw.pageParam) || 'page',
      searchUrl,
      mirrors: normalizeMirrors(raw.mirrors != null ? raw.mirrors : raw.fallbackUrls),
      mirrorLinkSelector: asArray(raw.mirrorLinkSelector)
        .map((entry) => cleanText(entry))
        .filter(Boolean),
      mirrorPattern,
      list,
      detail: {
        magnetSelector: asArray(detailRaw.magnetSelector)
          .map((entry) => cleanText(entry))
          .filter(Boolean),
        magnetRegex: regexFields.magnetRegex,
        streamRegex: regexFields.streamRegex,
        size: cleanText(detailRaw.size),
        date: cleanText(detailRaw.date),
        gallerySelector: asArray(detailRaw.gallerySelector)
          .map((entry) => cleanText(entry))
          .filter(Boolean),
        actorsSelector: asArray(detailRaw.actorsSelector)
          .map((entry) => cleanText(entry))
          .filter(Boolean),
        coverSelector: asArray(detailRaw.coverSelector)
          .map((entry) => cleanText(entry))
          .filter(Boolean),
        descSelector: asArray(detailRaw.descSelector)
          .map((entry) => cleanText(entry))
          .filter(Boolean),
      },
      discover: normalizeDiscoverEntries(raw.discover, searchUrl),
    };
  }

  if (type === 'tme_web') {
    const rawChannels = [];
    if (raw.channels) rawChannels.push(...asArray(raw.channels));
    if (raw.channel) rawChannels.push(raw.channel);
    if (raw.channelUrl) rawChannels.push(raw.channelUrl);
    if (!rawChannels.length) {
      throw new Error(`tme_web 数据源至少需要一个频道：${id}`);
    }

    const seen = new Set();
    const channels = [];
    for (const entry of rawChannels) {
      const normalized = normalizeTmeChannel(entry);
      if (seen.has(normalized.name)) continue;
      seen.add(normalized.name);
      channels.push(normalized);
    }

    return {
      id,
      name,
      type,
      enabled,
      channels,
      channel: channels[0].name,
    };
  }

  const feedUrl = cleanText(raw.url || raw.feedUrl || raw.searchUrl);
  if (!feedUrl) throw new Error(`rss 数据源缺少 url：${id}`);
  try {
    validateHttpUrl(feedUrl);
  } catch (err) {
    throw new Error(`rss 数据源的 url 非法：${err.message}`);
  }

  return {
    id,
    name,
    type,
    enabled,
    url: feedUrl,
  };
}

/**
 * 校验并规范化源包：schemaVersion 必须为 1，sources 必须为数组。
 * @param {object} pack
 * @returns {{schemaVersion:1, sources:object[]}}
 */
function validateSourcePack(pack) {
  if (!pack || typeof pack !== 'object' || Array.isArray(pack)) {
    throw new Error('源包必须是对象');
  }
  if (pack.schemaVersion !== 1) {
    throw new Error(
      `schemaVersion 必须为 1，当前为 ${JSON.stringify(pack.schemaVersion)}`
    );
  }
  if (!Array.isArray(pack.sources)) {
    throw new Error('sources 必须是数组');
  }

  const seen = new Set();
  const sources = pack.sources.map((raw, index) => {
    let source;
    try {
      source = normalizeSource(raw);
    } catch (err) {
      throw new Error(`sources[${index}] 无效：${err.message}`);
    }
    if (seen.has(source.id)) {
      throw new Error(`sources[${index}] 的 id 重复：${source.id}`);
    }
    seen.add(source.id);
    return source;
  });

  return Object.assign({}, pack, { schemaVersion: 1, sources });
}

/* ------------------------------------------------------------------ */
/* web_rule                                                            */
/* ------------------------------------------------------------------ */

/**
 * 基于主站 URL 构造候选地址列表：首项为主站，随后把 origin 依次替换为各镜像。
 * 保持 pathname + search 不变，非法主站 URL 返回空数组。
 *
 * 若该主站 origin 有健康镜像记忆，则把该镜像提到首位（主站其次），
 * 传入 opts.skipPreferred 时忽略记忆、始终按原顺序返回。
 * @param {string} primaryUrl
 * @param {string[]} mirrors
 * @param {{skipPreferred?:boolean}} [opts]
 * @returns {string[]}
 */
function buildMirrorUrls(primaryUrl, mirrors, opts = {}) {
  let parsed;
  try {
    parsed = new URL(validateHttpUrl(primaryUrl));
  } catch (_err) {
    return [];
  }

  const primaryCandidate = parsed.toString();
  const mirrorUrls = [];
  for (const origin of normalizeMirrors(mirrors)) {
    if (origin === parsed.origin) continue;
    const candidate = `${origin}${parsed.pathname}${parsed.search}`;
    if (candidate !== primaryCandidate && !mirrorUrls.includes(candidate)) {
      mirrorUrls.push(candidate);
    }
  }

  const skipPreferred = Boolean(opts && opts.skipPreferred);
  const preferredOrigin = skipPreferred ? '' : preferredOriginMap.get(parsed.origin);
  if (preferredOrigin && preferredOrigin !== parsed.origin) {
    const preferredUrl = `${preferredOrigin}${parsed.pathname}${parsed.search}`;
    if (mirrorUrls.includes(preferredUrl)) {
      return [
        preferredUrl,
        primaryCandidate,
        ...mirrorUrls.filter((url) => url !== preferredUrl),
      ];
    }
  }

  return [primaryCandidate, ...mirrorUrls];
}

/**
 * 带镜像容灾的抓取：先请求主站，网络失败/超时或 5xx/403/404 时按顺序尝试镜像，
 * 返回首个 ok 的响应；全部失败时返回最后一次响应或抛出最后一个错误。
 *
 * 镜像命中成功后把 origin 记入 preferredOriginMap，后续请求优先命中；
 * 主站恢复成功时清除该记忆。
 * @param {string} primaryUrl
 * @param {string[]} mirrors
 * @param {object} [opts]
 * @returns {Promise<{ok:boolean,status:number,url:string,text:string,contentType:string}>}
 */
async function fetchWithMirrors(primaryUrl, mirrors, opts = {}) {
  const urls = buildMirrorUrls(primaryUrl, mirrors, opts);
  if (!urls.length) return fetchText(primaryUrl, fetchOptions(opts));

  const primaryOrigin = urlOrigin(primaryUrl);
  let lastRes = null;
  let lastErr = null;

  for (let index = 0; index < urls.length; index += 1) {
    const url = urls[index];
    const isLast = index === urls.length - 1;

    let res;
    try {
      res = await fetchText(url, fetchOptions(opts));
    } catch (err) {
      lastErr = err;
      lastRes = null;
      if (isLast) break;
      continue;
    }

    if (res.ok) {
      const usedOrigin = urlOrigin(res.url || url);
      if (primaryOrigin && usedOrigin) {
        if (usedOrigin !== primaryOrigin) preferredOriginMap.set(primaryOrigin, usedOrigin);
        else preferredOriginMap.delete(primaryOrigin);
      }
      return res;
    }

    lastRes = res;
    lastErr = null;

    const retryable =
      res.status >= 500 || res.status === 403 || res.status === 404;
    if (!retryable || isLast) break;
  }

  if (lastRes) return lastRes;
  throw lastErr || new Error('请求失败');
}

function buildSearchUrl(template, query, page) {
  const keyword = query == null ? '' : String(query);
  let url = String(template || '');
  if (url.includes('{q}')) url = url.split('{q}').join(encodeURIComponent(keyword));
  if (url.includes('{page}')) url = url.split('{page}').join(String(page));
  return validateHttpUrl(url);
}

/**
 * 从页面中按 mirrorLinkSelector 抽取备用镜像 origin。
 *
 * 选择器支持 selector / selector@attr1||attr2（默认 href）；mirrorPattern 存在时，
 * 仅保留 href 或链接文本匹配该正则的候选。排除 primaryOrigin 与已有 src.mirrors，
 * 去重后最多返回 MAX_DISCOVERED_MIRRORS 个。
 * @param {string} html
 * @param {string} baseUrl
 * @param {object} src 已归一化的数据源
 * @returns {string[]}
 */
function extractDiscoveredMirrors(html, baseUrl, src) {
  const source = src && typeof src === 'object' ? src : {};
  const specs = asArray(source.mirrorLinkSelector)
    .map((entry) => cleanText(entry))
    .filter(Boolean);
  if (!specs.length) return [];

  let pattern = null;
  if (source.mirrorPattern) {
    try {
      pattern = new RegExp(source.mirrorPattern, 'i');
    } catch (_err) {
      return [];
    }
  }

  const $ = cheerio.load(String(html || ''));
  const primaryOrigin = urlOrigin(source.searchUrl || baseUrl);
  const known = new Set(normalizeMirrors(source.mirrors));
  const origins = [];

  for (const spec of specs) {
    if (origins.length >= MAX_DISCOVERED_MIRRORS) break;
    const parsed = parseSelectorSpec(spec);
    if (!parsed) continue;

    let selection;
    try {
      selection = $(parsed.selector);
    } catch (_err) {
      continue;
    }
    if (!selection || !selection.length) continue;

    const attrs = parsed.attrs.length ? parsed.attrs : ['href'];
    selection.each((_index, el) => {
      if (origins.length >= MAX_DISCOVERED_MIRRORS) return false;
      const node = $(el);

      for (const attr of attrs) {
        const raw = node.attr(attr);
        if (raw == null || !String(raw).trim()) continue;

        const resolved = resolveRelativeUrl(baseUrl, String(raw).trim());
        const origin = urlOrigin(resolved);
        if (!origin) continue;
        if (origin === primaryOrigin || known.has(origin) || origins.includes(origin)) {
          continue;
        }
        if (pattern) {
          const text = cleanText(node.text());
          if (!pattern.test(resolved) && !pattern.test(text)) continue;
        }
        origins.push(origin);
        if (origins.length >= MAX_DISCOVERED_MIRRORS) return false;
      }
      return undefined;
    });
  }

  return origins;
}

/**
 * 页面抓取成功后通知上层发现的新镜像；同一轮请求内按 seen 去重。
 * @param {object} src
 * @param {string} html
 * @param {string} baseUrl
 * @param {object} opts
 * @param {Set<string>} seen
 * @returns {string[]}
 */
function notifyDiscoveredMirrors(src, html, baseUrl, opts, seen) {
  const callback =
    opts && typeof opts.onDiscoveredMirrors === 'function'
      ? opts.onDiscoveredMirrors
      : null;
  if (!callback) return [];
  if (!Array.isArray(src.mirrorLinkSelector) || !src.mirrorLinkSelector.length) {
    return [];
  }

  const found = extractDiscoveredMirrors(html, baseUrl, src).filter(
    (origin) => !seen.has(origin)
  );
  if (!found.length) return [];

  for (const origin of found) seen.add(origin);
  try {
    callback(src.id, found);
  } catch (_err) {
    // 上层回调失败不影响抓取结果。
  }
  return found;
}

/**
 * 解析单页 web_rule 列表。
 * @param {object} src 已规范化的数据源
 * @param {{text:string, url?:string}} res 列表响应
 * @param {string} fallbackUrl 响应缺少 url 时的回退地址
 * @param {number} page 当前页码（用于生成跨页唯一 id）
 * @returns {object[]}
 */
function parseWebRuleListPage(src, res, fallbackUrl, page) {
  const $ = cheerio.load(res.text);
  const base = res.url || fallbackUrl;
  const items = [];

  $(src.list.item).each((index, el) => {
    const node = $(el);
    const itemHtml = $.html(node);
    const text = cleanText(node.text());

    let title = src.list.title ? readSpecText($, node, src.list.title) : '';
    if (!title) title = text.slice(0, 120);

    const detailRaw = readSpecText($, node, src.list.detailUrl);
    const detailUrl = detailRaw ? resolveRelativeUrl(base, detailRaw) : '';

    const coverRaw = readSpecText($, node, src.list.cover);
    const cover = coverRaw ? resolveRelativeUrl(base, coverRaw) || '' : '';

    const meta = readSpecText($, node, src.list.meta);
    const dateRaw = readSpecText($, node, src.list.date);
    const sizeRaw = readSpecText($, node, src.list.size);
    const date = normalizeDate(dateRaw) || findDateText(meta) || findDateText(text);
    const size = findSize(sizeRaw) || findSize(meta) || findSize(text);

    let magnets = extractMagnets(itemHtml);
    if (src.list.magnet) {
      const extra = collectSpecValues($, node, src.list.magnet);
      magnets = dedupeMagnets([...magnets, ...extractMagnets(extra.join('\n'))]);
    }

    const streams = extractStreams(itemHtml);
    const externalLinks = extractExternalLinks(itemHtml);
    const codes = extractCodes(`${title} ${text}`);

    items.push(
      makeItem({
        id: `${src.id}:${page}:${index + 1}`,
        sourceId: src.id,
        sourceName: src.name,
        sourceType: src.type,
        title,
        codes,
        cover,
        meta,
        date,
        size,
        detailUrl,
        magnets,
        streams,
        externalLinks,
        mediaStatus: null,
        needsDetail: Boolean(detailUrl && !magnets.length),
      })
    );
  });

  return items;
}

/**
 * 按规则抓取 web_rule 列表页，支持 {page} 模板多页顺序抓取。
 *
 * - 无 {page} 占位符时只抓 startPage 一页；
 * - 有 {page} 且 maxPages > 1 时按 startPage..startPage+maxPages-1 顺序抓取；
 * - 空页 / 整页重复（站点忽略 {page}）提前停止；
 * - startPage 之后的页请求失败时保留已抓取结果，只有首屏失败才抛错。
 *
 * @param {object} source
 * @param {string} query
 * @param {object} [opts]
 * @param {number} [opts.page=1] 起始页码
 * @param {number} [opts.maxPages=1] 最多抓取页数（上限 10）
 * @returns {Promise<object[]>}
 */
async function searchWebRule(source, query, opts = {}) {
  const src = normalizeSource(source);
  if (src.type !== 'web_rule') throw new Error('searchWebRule 仅支持 web_rule 数据源');

  const startPage =
    Number.isFinite(opts.page) && opts.page > 0 ? Math.floor(opts.page) : 1;
  const maxPages =
    Number.isFinite(opts.maxPages) && opts.maxPages > 0
      ? Math.min(10, Math.floor(opts.maxPages))
      : 1;
  const supportsPaging = String(src.searchUrl).includes('{page}');
  const pageCount = supportsPaging ? maxPages : 1;

  const items = [];
  const seenKeys = new Set();
  const seenMirrors = new Set();

  for (let offset = 0; offset < pageCount; offset += 1) {
    const currentPage = startPage + offset;
    const url = buildSearchUrl(src.searchUrl, query, currentPage);

    let res;
    try {
      res = await fetchWithMirrors(url, src.mirrors, opts);
    } catch (err) {
      if (offset === 0) throw err;
      break;
    }
    if (!res.ok) {
      const error = new Error(`列表请求失败：HTTP ${res.status}`);
      if (offset === 0) throw error;
      break;
    }

    notifyDiscoveredMirrors(src, res.text, res.url || url, opts, seenMirrors);

    const pageItems = parseWebRuleListPage(src, res, url, currentPage);

    // 空页：没有更多内容，停止翻页。
    if (!pageItems.length) break;

    let freshCount = 0;
    for (const item of pageItems) {
      const key = item.detailUrl || item.title || '';
      if (key) {
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      items.push(item);
      freshCount += 1;
    }

    // 整页都是重复条目，说明站点忽略了 {page} 参数，停止翻页。
    if (!freshCount) break;
  }

  return items;
}

/**
 * 从详情页提取剧照列表。
 * 每个选择器支持 selector 或 selector@attr1||attr2 语法：
 *  - 含 @attr 时按属性顺序取 url；否则取 href / data-original / data-src / src。
 *  - 匹配节点（或内部 <img>）的 data-original / data-src / src 作为缩略图，缺省等于 url。
 * 结果按 url 去重并限制最多 24 张。
 * @param {object} $ cheerio 实例
 * @param {string} base 页面基准地址
 * @param {string[]} specs 选择器配置列表
 * @returns {{url:string, thumb:string}[]}
 */
function extractPreviews($, base, specs) {
  const previews = [];
  const seen = new Set();
  const thumbAttrs = ['data-original', 'data-src', 'src'];

  for (const spec of specs || []) {
    const parsed = parseSelectorSpec(spec);
    if (!parsed) continue;

    let selection;
    try {
      selection = $(parsed.selector);
    } catch (_err) {
      continue;
    }
    if (!selection || !selection.length) continue;

    selection.each((_index, el) => {
      if (previews.length >= 24) return false;

      const node = $(el);
      let rawUrl = '';

      if (parsed.attrs.length) {
        for (const attr of parsed.attrs) {
          const value = node.attr(attr);
          if (value != null && String(value).trim()) {
            rawUrl = String(value).trim();
            break;
          }
        }
      } else {
        for (const attr of ['href', ...thumbAttrs]) {
          const value = node.attr(attr);
          if (value != null && String(value).trim()) {
            rawUrl = String(value).trim();
            break;
          }
        }
      }

      const url = resolveRelativeUrl(base, rawUrl);
      if (!url || seen.has(url)) return;
      seen.add(url);

      const tagName = String(el.name || el.tagName || '').toLowerCase();
      const imgNode =
        tagName === 'img' ? node : node.find('img').first();

      let thumb = '';
      if (imgNode && imgNode.length) {
        for (const attr of thumbAttrs) {
          const value = imgNode.attr(attr);
          if (value != null && String(value).trim()) {
            thumb = resolveRelativeUrl(base, String(value).trim());
            if (thumb) break;
          }
        }
      }

      previews.push({ url, thumb: thumb || url });
    });
  }

  return previews.slice(0, 24);
}

/**
 * 无意义的演员占位词，如「暂无」「未知」「N/A」等。
 */
const MEANINGLESS_ACTOR_RE =
  /^(?:暂无|未知|无|暂无演员|未知演员|暂无数据|未知数据|n\/?a|none|null|unknown|[-—–?？]+)$/i;

/**
 * 是否为可用的图片地址（http/https）。
 * @param {string} raw
 * @returns {boolean}
 */
function isHttpImageUrl(raw) {
  return /^https?:\/\//i.test(String(raw || ''));
}

/**
 * 从详情页收集演员名单：遍历所有匹配元素，清洗文本、过滤空串与无意义词、去重，
 * 最多保留 12 个。
 * @param {object} $ cheerio 实例
 * @param {string[]} specs 选择器配置列表
 * @returns {string[]}
 */
function extractActors($, specs) {
  const actors = [];
  const seen = new Set();

  for (const spec of specs || []) {
    if (actors.length >= 12) break;

    const parsed = parseSelectorSpec(spec);
    if (!parsed) continue;

    let selection;
    try {
      selection = $(parsed.selector);
    } catch (_err) {
      continue;
    }
    if (!selection || !selection.length) continue;

    selection.each((_index, el) => {
      if (actors.length >= 12) return false;
      const node = $(el);

      let name = '';
      if (parsed.attrs.length) {
        for (const attr of parsed.attrs) {
          const value = node.attr(attr);
          if (value != null && cleanText(value)) {
            name = cleanText(value);
            break;
          }
        }
      } else {
        name = cleanText(node.text());
      }

      if (!name || MEANINGLESS_ACTOR_RE.test(name) || seen.has(name)) return undefined;
      seen.add(name);
      actors.push(name);
      return undefined;
    });
  }

  return actors;
}

/**
 * 从详情页提取更高清封面：按 selector@attr1||attr2 顺序取首个合法 http(s) 图片地址。
 * @param {object} $ cheerio 实例
 * @param {string} base 页面基准地址
 * @param {string[]} specs 选择器配置列表
 * @returns {string}
 */
function extractDetailCover($, base, specs) {
  const defaultAttrs = ['data-original', 'data-src', 'src', 'href'];

  for (const spec of specs || []) {
    const parsed = parseSelectorSpec(spec);
    if (!parsed) continue;

    let selection;
    try {
      selection = $(parsed.selector);
    } catch (_err) {
      continue;
    }
    if (!selection || !selection.length) continue;

    const attrs = parsed.attrs.length ? parsed.attrs : defaultAttrs;
    let found = '';

    selection.each((_index, el) => {
      const node = $(el);
      for (const attr of attrs) {
        const value = node.attr(attr);
        if (value == null || !String(value).trim()) continue;

        const resolved = resolveRelativeUrl(base, String(value).trim());
        if (resolved && isHttpImageUrl(resolved)) {
          found = resolved;
          return false;
        }
      }
      return undefined;
    });

    if (found) return found;
  }

  return '';
}

/**
 * 从详情页提取简介：返回首个非空的选择器文本。
 * @param {object} $ cheerio 实例
 * @param {string[]} specs 选择器配置列表
 * @returns {string}
 */
function extractDetailMeta($, specs) {
  for (const spec of specs || []) {
    const text = readSpecText($, null, spec);
    if (text) return text;
  }
  return '';
}

/**
 * 抓取 web_rule 详情页。
 * @param {object} source
 * @param {string} detailUrl
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
async function fetchWebRuleDetail(source, detailUrl, opts = {}) {
  const src = normalizeSource(source);
  if (src.type !== 'web_rule') throw new Error('fetchWebRuleDetail 仅支持 web_rule 数据源');

  const target = validateHttpUrl(detailUrl);

  // 详情页 origin 属于主站或任一镜像时才走镜像容灾，避免误改外部域名。
  const allowedOrigins = new Set(
    [urlOrigin(src.searchUrl), ...src.mirrors].filter(Boolean)
  );
  const targetOrigin = urlOrigin(target);
  const res = allowedOrigins.has(targetOrigin)
    ? await fetchWithMirrors(target, src.mirrors, opts)
    : await fetchText(target, fetchOptions(opts));
  if (!res.ok) throw new Error(`详情请求失败：HTTP ${res.status}`);

  notifyDiscoveredMirrors(src, res.text, res.url || target, opts, new Set());

  const html = res.text;
  const base = res.url || target;
  const $ = cheerio.load(html);
  const pageText = cleanText($('body').text() || $.root().text());

  // 1) 选择器
  const selectorCandidates = [];
  for (const spec of src.detail.magnetSelector) {
    selectorCandidates.push(...collectSpecValues($, null, spec));
  }
  let magnets = dedupeMagnets(extractMagnets(selectorCandidates.join('\n')));

  // 2) 正则
  if (src.detail.magnetRegex) {
    const regex = new RegExp(src.detail.magnetRegex, 'gi');
    const matches = [];
    for (const match of html.matchAll(regex)) matches.push(match[0]);
    magnets = dedupeMagnets([...magnets, ...extractMagnets(matches.join('\n'))]);
  }

  // 3) 兜底：整页扫描；若前两步仅抽到裸链接缺少体积或标签，也从整页 HTML 上下文按 hash 回填
  const htmlMagnets = extractMagnets(html);
  if (!magnets.length) {
    magnets = htmlMagnets;
  } else if (htmlMagnets.length && magnets.some((m) => !m.size || !m.tags || !m.tags.length)) {
    const byHash = new Map();
    for (const entry of htmlMagnets) {
      if (entry && entry.hash && !byHash.has(entry.hash)) byHash.set(entry.hash, entry);
    }
    magnets = magnets.map((m) => {
      const enriched = m && m.hash ? byHash.get(m.hash) : null;
      if (!enriched) return m;
      const mergedTags = Array.isArray(m.tags) ? m.tags.slice() : [];
      if (Array.isArray(enriched.tags)) {
        for (const tag of enriched.tags) {
          if (tag && !mergedTags.includes(tag)) mergedTags.push(tag);
        }
      }
      return Object.assign({}, m, {
        name: m.name || enriched.name || '',
        size: m.size || enriched.size || '',
        tags: mergedTags,
      });
    });
  }

  let streams = [];
  if (src.detail.streamRegex) {
    const regex = new RegExp(src.detail.streamRegex, 'gi');
    const matches = [];
    for (const match of html.matchAll(regex)) matches.push(match[0]);
    streams = extractStreams(matches.join('\n'));
  }
  if (!streams.length) streams = extractStreams(html);

  const size =
    findSize(readSpecText($, null, src.detail.size)) ||
    findSize(pageText) ||
    '';
  const date =
    normalizeDate(readSpecText($, null, src.detail.date)) ||
    normalizeDate($('time[datetime]').first().attr('datetime')) ||
    findDateText(pageText);

  const title =
    cleanText($('h1').first().text()) ||
    cleanText($('title').first().text()) ||
    '';

  const codes = extractCodes(`${title} ${pageText}`);

  const previews = Array.isArray(src.detail.gallerySelector) && src.detail.gallerySelector.length
    ? extractPreviews($, base, src.detail.gallerySelector)
    : [];

  const actors = Array.isArray(src.detail.actorsSelector) && src.detail.actorsSelector.length
    ? extractActors($, src.detail.actorsSelector)
    : [];
  const cover = Array.isArray(src.detail.coverSelector) && src.detail.coverSelector.length
    ? extractDetailCover($, base, src.detail.coverSelector)
    : '';
  const meta = Array.isArray(src.detail.descSelector) && src.detail.descSelector.length
    ? extractDetailMeta($, src.detail.descSelector)
    : '';

  return {
    detailUrl: base,
    title,
    size,
    date,
    actors,
    cover,
    meta,
    magnets,
    streams,
    externalLinks: extractExternalLinks(html),
    codes,
    previews,
  };
}

/* ------------------------------------------------------------------ */
/* discover（推荐 / 发现榜单）                                          */
/* ------------------------------------------------------------------ */

/**
 * 固定并发上限执行异步任务，结果按输入顺序返回。
 * @param {any[]} list
 * @param {number} limit
 * @param {(entry:any, index:number)=>Promise<any>} worker
 * @returns {Promise<any[]>}
 */
async function mapWithConcurrency(list, limit, worker) {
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

/**
 * 构建 discover 榜单分页地址：替换 {page} / {q} 占位符并校验为合法 http(s) URL。
 * @param {string} template
 * @param {number} page
 * @returns {string}
 */
function buildDiscoverUrl(template, page) {
  let url = String(template || '');
  if (url.includes('{page}')) url = url.split('{page}').join(String(page));
  if (url.includes('{q}')) url = url.split('{q}').join('');
  return validateHttpUrl(url);
}

/**
 * 把详情页结果合并进列表条目：
 * 磁力 / 播放直链 / 外链 / 编号 / 剧照优先取详情页，演员为空时回退关键词，
 * 封面优先详情页高清封面，简介仅在更长时覆盖，体积 / 日期优先详情页。
 * @param {object} item
 * @param {object} detail
 * @param {string} query
 * @returns {object}
 */
function mergeDetailIntoItem(item, detail, query) {
  const actors =
    Array.isArray(detail.actors) && detail.actors.length
      ? detail.actors
      : [query];
  const meta =
    detail.meta && String(detail.meta).length > String(item.meta || '').length
      ? detail.meta
      : item.meta;

  const preferDetail = (detailValue, itemValue) =>
    Array.isArray(detailValue) && detailValue.length ? detailValue : itemValue;

  return Object.assign({}, item, {
    magnets: preferDetail(detail.magnets, item.magnets),
    streams: preferDetail(detail.streams, item.streams),
    externalLinks: preferDetail(detail.externalLinks, item.externalLinks),
    codes: preferDetail(detail.codes, item.codes),
    previews: preferDetail(detail.previews, item.previews),
    actors,
    cover: detail.cover || item.cover,
    meta,
    size: detail.size || item.size,
    date: detail.date || item.date,
    needsDetail: false,
  });
}

/**
 * 从候选池按确定性周种子循环挑选 perQuery 条，实现跨周轮换、同周稳定。
 * @param {object[]} pool
 * @param {number} perQuery
 * @param {number} weekSeed
 * @param {number} queryIndex
 * @returns {object[]}
 */
function pickWeeklyFromPool(pool, perQuery, weekSeed, queryIndex) {
  if (!pool.length) return [];
  const start =
    ((((weekSeed + queryIndex) % pool.length) + pool.length) % pool.length);
  const count = Math.min(perQuery, pool.length);
  const picked = [];
  for (let offset = 0; offset < count; offset += 1) {
    picked.push(pool[(start + offset) % pool.length]);
  }
  return picked;
}

/**
 * 在开启 maxActors 限制时，逐条抓取详情页判定演员数量，收集合格条目。
 * 每次最多检查前 8 条带 detailUrl 的候选，单条失败不阻塞后续候选。
 * @param {object} src
 * @param {object} feed
 * @param {object[]} candidates 已按标题过滤的候选
 * @param {string} query
 * @param {object} opts
 * @param {boolean} weekly
 * @returns {Promise<object[]>}
 */
async function collectActorEligible(src, feed, candidates, query, opts, weekly) {
  const poolLimit = weekly
    ? Math.max(4, feed.perQuery * 4)
    : feed.perQuery;
  const pool = [];
  const usedKeys = new Set();
  let checked = 0;

  for (const item of candidates) {
    if (pool.length >= poolLimit) break;
    if (checked >= 8) break;
    if (!item.detailUrl) continue;

    const key = item.detailUrl || item.title || '';
    if (key && usedKeys.has(key)) continue;
    checked += 1;

    let detail;
    try {
      detail = await fetchWebRuleDetail(src, item.detailUrl, opts);
    } catch (_err) {
      // 单条详情失败：跳过，不影响其它候选。
      continue;
    }
    if (!detail || !Array.isArray(detail.actors)) continue;
    if (detail.actors.length > feed.maxActors) continue;

    if (key) usedKeys.add(key);
    pool.push(mergeDetailIntoItem(item, detail, query));
  }

  return pool;
}

/**
 * 多关键词聚合榜单：并发抓取 feed.queries 的首页，先按 excludeTitlePattern 过滤标题，
 * 再按 maxActors / pickMode 精选条目：
 *  - maxActors > 0 且配置 actorsSelector 时，逐条抓取详情页剔除多人合集；
 *  - pickMode === "weekly" 时按周种子从候选池轮换，同周结果稳定；
 *  - 否则每个关键词保留前 perQuery 条（按 detailUrl || title 去重）。
 * actors 为空时填入关键词本身，最后跨关键词去重并按 date 倒序返回。
 * @param {object} src 已归一化的数据源
 * @param {object} feed 已归一化的 discover 条目（queries.length > 0）
 * @param {object} opts
 * @returns {Promise<object[]>}
 */
async function fetchDiscoverFeedByQueries(src, feed, opts) {
  const parseSrc = Object.assign({}, src, { list: feed.list || src.list });
  const seenMirrors = new Set();

  const weekSeed = Number.isFinite(opts.weekSeed)
    ? Math.floor(opts.weekSeed)
    : Math.floor(Date.now() / (7 * 86400 * 1000));

  const weekly = feed.pickMode === 'weekly';

  let excludeRe = null;
  if (feed.excludeTitlePattern) {
    try {
      excludeRe = new RegExp(feed.excludeTitlePattern, 'i');
    } catch (_err) {
      excludeRe = null;
    }
  }

  const filterByTitle = (items) => {
    if (!excludeRe) return items;
    return items.filter(
      (item) => !excludeRe.test(`${item.title} ${item.meta}`)
    );
  };

  const enforceActors =
    feed.maxActors > 0 &&
    src.detail &&
    Array.isArray(src.detail.actorsSelector) &&
    src.detail.actorsSelector.length > 0;

  const grouped = await mapWithConcurrency(
    feed.queries,
    MAX_QUERY_CONCURRENCY,
    async (query, queryIndex) => {
      try {
        const url = buildSearchUrl(feed.url, query, 1);
        const res = await fetchWithMirrors(url, src.mirrors, opts);
        if (!res.ok) return [];

        notifyDiscoveredMirrors(src, res.text, res.url || url, opts, seenMirrors);

        const candidates = filterByTitle(
          parseWebRuleListPage(parseSrc, res, url, 1)
        );

        let pool;
        if (enforceActors) {
          pool = await collectActorEligible(
            src,
            feed,
            candidates,
            query,
            opts,
            weekly
          );
        } else {
          const cap = weekly ? 6 : feed.perQuery;
          const usedKeys = new Set();
          pool = [];
          for (const item of candidates) {
            if (pool.length >= cap) break;
            const key = item.detailUrl || item.title || '';
            if (key && usedKeys.has(key)) continue;
            if (key) usedKeys.add(key);
            pool.push(
              Object.assign({}, item, {
                actors:
                  Array.isArray(item.actors) && item.actors.length
                    ? item.actors
                    : [query],
              })
            );
          }
        }

        const chosen = weekly
          ? pickWeeklyFromPool(pool, feed.perQuery, weekSeed, queryIndex)
          : pool.slice(0, feed.perQuery);

        return chosen.map((item, index) =>
          Object.assign({}, item, {
            id: `${src.id}:q${queryIndex + 1}:${index + 1}`,
          })
        );
      } catch (_err) {
        // 单个关键词失败不影响其它关键词。
        return [];
      }
    }
  );

  const items = [];
  const seenKeys = new Set();
  for (const group of grouped) {
    for (const item of group || []) {
      const key = item.detailUrl || item.title || '';
      if (key) {
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      items.push(item);
    }
  }

  // Array.prototype.sort 稳定，日期相同保持关键词顺序。
  const ranked = items.map((item, index) => ({ item, index }));
  ranked.sort((a, b) => {
    const dateA = String(a.item.date || '');
    const dateB = String(b.item.date || '');
    if (dateA !== dateB) {
      if (!dateA) return 1;
      if (!dateB) return -1;
      return dateB.localeCompare(dateA);
    }
    return a.index - b.index;
  });

  const output = ranked.map((entry) => entry.item);
  Object.defineProperty(output, 'hasPaging', {
    value: false,
    enumerable: false,
    configurable: true,
  });
  return output;
}

/**
 * 抓取某个 discover 榜单。
 *
 * - feed.queries 非空时按多关键词聚合（每个关键词首页，精选 perQuery 条）；
 * - 否则按单页 / {page} 多页 URL 榜单抓取。
 *
 * @param {object} source 已配置 discover 的 web_rule 源
 * @param {string} feedId 榜单 id
 * @param {object} [opts]
 * @param {number} [opts.page=1] 起始页码
 * @param {number} [opts.maxPages=1] 最多抓取页数（上限 5）
 * @returns {Promise<object[]>}
 */
async function fetchDiscoverFeed(source, feedId, opts = {}) {
  const src = normalizeSource(source);
  if (src.type !== 'web_rule') {
    throw new Error('fetchDiscoverFeed 仅支持 web_rule 数据源');
  }

  const feeds = Array.isArray(src.discover) ? src.discover : [];
  const targetId = String(feedId == null ? '' : feedId);
  const feed = feeds.find((entry) => entry.id === targetId);
  if (!feed) throw new Error(`未找到推荐榜单：${targetId || '(空)'}`);

  if (Array.isArray(feed.queries) && feed.queries.length) {
    return fetchDiscoverFeedByQueries(src, feed, opts);
  }

  // 子榜单未配置 list 时继承当前源列表规则。
  const parseSrc = Object.assign({}, src, { list: feed.list || src.list });

  const startPage =
    Number.isFinite(opts.page) && opts.page > 0 ? Math.floor(opts.page) : 1;
  const maxPages =
    Number.isFinite(opts.maxPages) && opts.maxPages > 0
      ? Math.min(5, Math.floor(opts.maxPages))
      : 1;
  const supportsPaging = String(feed.url).includes('{page}');
  const pageCount = supportsPaging ? maxPages : 1;

  const items = [];
  const seenKeys = new Set();
  const seenMirrors = new Set();

  for (let offset = 0; offset < pageCount; offset += 1) {
    const currentPage = startPage + offset;
    const url = buildDiscoverUrl(feed.url, currentPage);

    const res = await fetchWithMirrors(url, src.mirrors, opts);
    if (!res.ok) {
      if (offset === 0) throw new Error(`推荐榜单请求失败：HTTP ${res.status}`);
      break;
    }

    notifyDiscoveredMirrors(src, res.text, res.url || url, opts, seenMirrors);

    const pageItems = parseWebRuleListPage(parseSrc, res, url, currentPage);
    if (!pageItems.length) break;

    let freshCount = 0;
    for (const item of pageItems) {
      const key = item.detailUrl || item.title || '';
      if (key) {
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      items.push(item);
      freshCount += 1;
    }
    if (!freshCount) break;
  }

  return items;
}

/* ------------------------------------------------------------------ */
/* tme_web                                                             */
/* ------------------------------------------------------------------ */

function buildTmeSearchUrl(name, query) {
  const base = `https://t.me/s/${name}`;
  const keyword = query == null ? '' : cleanText(query);
  return keyword ? `${base}?q=${encodeURIComponent(keyword)}` : base;
}

function titleFromText(text) {
  const cleaned = cleanText(
    String(text || '')
      .replace(/magnet:\?[^\s"'<>]+/gi, ' ')
      .replace(/https?:\/\/[^\s"'<>]+/gi, ' ')
  );
  return cleaned.slice(0, 120);
}

/**
 * 解析 t.me/s/<channel> 页面。
 * @param {string} html
 * @param {{source?:object, channel?:object}} [context]
 * @returns {{restricted:boolean, notFound:boolean, items:object[]}}
 */
function parseTmePage(html, context = {}) {
  const $ = cheerio.load(html);
  const source = context.source || null;
  const channel = context.channel || null;
  const selections = [];

  $('div.tgme_widget_message_wrap').each((_index, el) => {
    const inner = $(el).find('div.tgme_widget_message').first();
    if (inner.length) selections.push(inner);
  });
  if (!selections.length) {
    $('div.tgme_widget_message').each((_index, el) => selections.push($(el)));
  }

  let restricted = false;
  let notFound = false;
  if (!selections.length) {
    const pageText = cleanText($('body').text());
    if (TME_SENSITIVE_RE.test(pageText)) restricted = true;
    else if (TME_NOT_FOUND_RE.test(pageText)) notFound = true;
  }

  const items = [];
  selections.forEach((node, index) => {
    const post = cleanText(node.attr('data-post') || '');
    const postId = post.split('/').filter(Boolean).pop() || String(index + 1);
    const messageHtml = $.html(node);
    const messageText = cleanText(node.find('.tgme_widget_message_text').first().text());
    const fullText = cleanText(node.text());

    const videoNode = node.find('video').first();
    const videoSrc = videoNode.length
      ? cleanText(
          videoNode.attr('src') ||
            videoNode.find('source').first().attr('src') ||
            ''
        )
      : '';

    const duration = cleanText(
      node.find('.tgme_widget_message_video_duration').first().text()
    );

    const dateRaw = node.find('time').first().attr('datetime') || '';
    const date = normalizeDate(dateRaw);

    const coverCandidates = [
      extractBackgroundUrl(
        node.find('.tgme_widget_message_photo_wrap').first().attr('style')
      ),
      extractBackgroundUrl(
        node.find('.tgme_widget_message_video_thumb').first().attr('style')
      ),
      extractBackgroundUrl(
        node
          .find('.tgme_widget_message_link_preview .link_preview_image')
          .first()
          .attr('style')
      ),
    ];
    const previewImg = node
      .find('.tgme_widget_message_link_preview img')
      .first()
      .attr('src');
    if (previewImg) coverCandidates.push(previewImg);
    const cover = coverCandidates.find(Boolean) || '';

    const magnets = extractMagnets(messageHtml);
    const streams = extractStreams(messageHtml);
    const externalLinks = extractExternalLinks(messageHtml);

    const previewTitle = cleanText(
      node.find('.tgme_widget_message_link_preview .link_preview_title').first().text()
    );
    const previewDescription = cleanText(
      node
        .find('.tgme_widget_message_link_preview .link_preview_description')
        .first()
        .text()
    );

    let title = titleFromText(messageText) || previewTitle;
    if (!title) title = `${channel ? channel.name : '频道'} #${postId}`;

    const tooBig = TME_TOO_BIG_RE.test(fullText);

    let mediaStatus = 'link_only';
    if (tooBig) mediaStatus = 'tg_too_big';
    else if (videoSrc) mediaStatus = 'playable_tg';
    else if (streams.length) mediaStatus = 'playable_ext';

    if (!messageText && !videoSrc && !cover && !magnets.length && !streams.length) {
      return;
    }

    const msgUrl = post ? `https://t.me/${post}` : '';
    const codes = extractCodes(`${title} ${messageText}`);

    items.push(
      makeItem({
        id: `${source ? source.id : 'tme'}:${channel ? channel.name : 'channel'}:${
          post.split('/').pop() || index + 1
        }`,
        sourceId: source ? source.id : '',
        sourceName: source ? source.name : channel ? channel.name : '',
        sourceType: 'tme_web',
        title,
        codes,
        cover,
        meta: previewDescription.slice(0, 160),
        date,
        size: findSize(fullText),
        duration,
        detailUrl: '',
        msgUrl,
        magnets,
        streams,
        externalLinks,
        mediaStatus,
        needsDetail: false,
      })
    );
  });

  return { restricted, notFound, items };
}

/**
 * 频道健康检查。
 * @param {string|object} channel
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
async function checkTmeChannel(channel, opts = {}) {
  const startedAt = Date.now();
  const finish = (payload) =>
    Object.assign(
      {
        channel: '',
        ok: false,
        status: 'error',
        message: '',
        messageCount: 0,
        sampleTitles: [],
        durationMs: Date.now() - startedAt,
      },
      payload,
      { durationMs: Date.now() - startedAt }
    );

  let info;
  try {
    info = normalizeTmeChannel(channel);
  } catch (err) {
    return finish({
      channel: cleanText(typeof channel === 'string' ? channel : ''),
      status: 'invalid',
      message: err.message,
    });
  }

  const url = buildTmeSearchUrl(info.name, opts && opts.query);
  try {
    const res = await fetchText(url, fetchOptions(opts));
    if (!res.ok) {
      return finish({
        channel: info.name,
        status: res.status === 404 ? 'not_found' : 'error',
        message: `HTTP ${res.status}`,
      });
    }

    const parsed = parseTmePage(res.text, { channel: info });
    if (parsed.restricted) {
      return finish({
        channel: info.name,
        status: 'restricted',
        message: '频道受限：Telegram 网页预览拒绝展示内容',
      });
    }
    if (parsed.notFound) {
      return finish({
        channel: info.name,
        status: 'not_found',
        message: '频道不存在或已失效',
      });
    }

    const count = parsed.items.length;
    return finish({
      channel: info.name,
      ok: true,
      status: count ? 'ok' : 'empty',
      message: count
        ? `频道可访问，解析到 ${count} 条消息`
        : '频道可访问，但没有解析到消息',
      messageCount: count,
      sampleTitles: parsed.items.slice(0, 3).map((item) => item.title),
    });
  } catch (err) {
    return finish({
      channel: info.name,
      status: 'error',
      message: err && err.message ? err.message : String(err),
    });
  }
}

/**
 * 按频道抓取 tme_web 源。
 * @param {object} source
 * @param {string} query
 * @param {object} [opts]
 * @returns {Promise<object[]>}
 */
async function searchTmeWeb(source, query, opts = {}) {
  const src = normalizeSource(source);
  if (src.type !== 'tme_web') throw new Error('searchTmeWeb 仅支持 tme_web 数据源');

  const results = await Promise.all(
    src.channels.map(async (channel) => {
      const url = buildTmeSearchUrl(channel.name, query);
      try {
        const res = await fetchText(url, fetchOptions(opts));
        if (!res.ok) {
          return {
            error: new Error(`频道 ${channel.name} 请求失败：HTTP ${res.status}`),
            status: res.status === 404 ? 'not_found' : 'error',
            items: [],
          };
        }
        const parsed = parseTmePage(res.text, { source: src, channel });
        if (parsed.restricted) return { restricted: true, items: [] };
        if (parsed.notFound) return { status: 'not_found', items: [] };
        return { items: parsed.items };
      } catch (err) {
        return { error: err, items: [] };
      }
    })
  );

  const items = results.reduce((all, entry) => all.concat(entry.items || []), []);
  if (!items.length) {
    const failure = results.find((entry) => entry.error);
    if (failure && failure.error) throw failure.error;
  }
  return items;
}

/* ------------------------------------------------------------------ */
/* rss                                                                 */
/* ------------------------------------------------------------------ */

function childNode($el, names) {
  const wanted = names.map((name) => name.toLowerCase());
  let found = null;
  $el.children().each((_index, el) => {
    if (found) return false;
    const tag = String(el.name || el.tagName || '').toLowerCase();
    if (wanted.includes(tag)) {
      found = el;
      return false;
    }
    return undefined;
  });
  return found;
}

/**
 * 递归拼接 DOM 节点的文本（兼容 xmlMode 下的 CDATA / 文本节点）。
 * @param {object} node
 * @returns {string}
 */
function nodeText(node) {
  if (!node) return '';
  if (typeof node.data === 'string') return node.data;
  const children = node.children || node.childNodes || [];
  let text = '';
  for (const child of children) text += ` ${nodeText(child)}`;
  return text;
}

function childText($el, names) {
  const node = childNode($el, names);
  return node ? cleanText(nodeText(node)) : '';
}

/**
 * 按 RSS 2.0 / Atom 抓取条目。
 * @param {object} source
 * @param {string} query
 * @param {object} [opts]
 * @returns {Promise<object[]>}
 */
async function searchRss(source, query, opts = {}) {
  const src = normalizeSource(source);
  if (src.type !== 'rss') throw new Error('searchRss 仅支持 rss 数据源');

  const res = await fetchText(src.url, fetchOptions(opts));
  if (!res.ok) throw new Error(`RSS 请求失败：HTTP ${res.status}`);

  const $ = cheerio.load(res.text, { xmlMode: true });
  const base = res.url || src.url;

  const rssItems = $('item').toArray();
  const atomEntries = $('entry').toArray();
  const entries = rssItems.length ? rssItems : atomEntries;

  const keyword = cleanText(query).toLowerCase();
  const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : 100;
  const items = [];

  entries.forEach((entry, index) => {
    const node = $(entry);
    const title = childText(node, ['title']);

    const linkNode = childNode(node, ['link']);
    const link =
      (linkNode && ($(linkNode).attr('href') || cleanText($(linkNode).text()))) || '';
    const detailUrl = link ? resolveRelativeUrl(base, link) || link : '';

    const body = childText(node, [
      'description',
      'summary',
      'content:encoded',
      'content',
      'encoded',
    ]);

    const date = normalizeDate(
      childText(node, ['pubDate', 'updated', 'published', 'dc:date'])
    );

    const entryXml = $.xml(entry);
    const magnets = extractMagnets(entryXml);
    const streams = [];
    const externalLinks = extractExternalLinks(entryXml);

    let cover = '';
    let size = '';

    const enclosure = childNode(node, ['enclosure']);
    if (enclosure) {
      const enclosureUrl = $(enclosure).attr('url') || $(enclosure).attr('href') || '';
      const enclosureType = String($(enclosure).attr('type') || '').toLowerCase();
      const enclosureLength = Number($(enclosure).attr('length'));
      const resolved = resolveRelativeUrl(base, enclosureUrl);

      if (enclosureType.startsWith('image/')) {
        cover = resolved || '';
      } else if (
        /^video\//.test(enclosureType) ||
        /\.(?:mp4|m3u8)(?:$|[?#])/i.test(enclosureUrl)
      ) {
        if (resolved) streams.push(resolved);
      }

      if (Number.isFinite(enclosureLength) && enclosureLength > 0) {
        size = formatBytes(enclosureLength);
      }
    }

    if (!streams.length) {
      for (const stream of extractStreams(entryXml)) {
        if (!streams.includes(stream)) streams.push(stream);
      }
    }

    if (!cover) {
      const mediaNode = childNode(node, ['media:content', 'media:thumbnail']);
      if (mediaNode) {
        cover = resolveRelativeUrl(base, $(mediaNode).attr('url') || '') || '';
      }
    }
    if (!cover) {
      const inlineImage = /<img[^>]+src=["']([^"']+)["']/i.exec(body);
      if (inlineImage) cover = resolveRelativeUrl(base, inlineImage[1]) || '';
    }

    if (!size) size = findSize(body);

    const codes = extractCodes(`${title} ${body}`);

    if (
      keyword &&
      !`${title} ${body} ${codes.join(' ')}`.toLowerCase().includes(keyword)
    ) {
      return;
    }

    if (items.length >= limit) return;

    items.push(
      makeItem({
        id: `${src.id}:${index + 1}`,
        sourceId: src.id,
        sourceName: src.name,
        sourceType: src.type,
        title,
        codes,
        cover,
        meta: '',
        date,
        size,
        duration: '',
        detailUrl,
        msgUrl: '',
        magnets,
        streams,
        externalLinks,
        mediaStatus: null,
        needsDetail: false,
      })
    );
  });

  return items;
}

module.exports = {
  normalizeSource,
  validateSourcePack,
  buildMirrorUrls,
  fetchWithMirrors,
  clearPreferredOrigins,
  extractDiscoveredMirrors,
  searchWebRule,
  fetchWebRuleDetail,
  fetchDiscoverFeed,
  normalizeTmeChannel,
  checkTmeChannel,
  searchTmeWeb,
  searchRss,
};
