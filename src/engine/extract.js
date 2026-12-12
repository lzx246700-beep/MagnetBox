'use strict';

/**
 * MagnetBox 内容抽取层（CommonJS）
 * 从 HTML / 纯文本中提取磁力链接、媒体编号、播放直链与公开网盘外链。
 */

const MAGNET_RE = /magnet:\?xt=urn:btih:([A-Za-z0-9]{32,40})[^\s"'<>]*/gi;
const URL_RE = /https?:\/\/[^\s"'<>\\`]+/gi;
const ANCHOR_RE = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>([\s\S]*?)<\/a>/gi;
const SIZE_RE = /(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|KB|GiB|MiB|KiB)\b/i;
const SIZE_UNIT_MAP = { TB: 'TB', GB: 'GB', MB: 'MB', KB: 'KB', GIB: 'GB', MIB: 'MB', KIB: 'KB' };

const TAG_RULES = [
  { tag: '4K', re: /4k|2160p|uhd/i },
  { tag: '1080P', re: /1080p|fullhd|full\s*hd|fhd/i },
  { tag: '720P', re: /720p|1280\s*x\s*720/i },
  { tag: 'HD', re: /\bhd\b|高清|hdrip|dvdrip/i },
  { tag: '中字', re: /中字|中文字幕|简中|繁中|chs|cht|chinese\s*sub/i },
  { tag: '字幕', re: /字幕|subtitle|subs\.|\bsrt\b/i },
  { tag: '无码', re: /无码|無碼|uncensored|uncen|leaked/i },
];

/**
 * 解码常见 HTML 实体（含数字实体）。
 * @param {string} input
 * @returns {string}
 */
function decodeEntities(input) {
  return String(input == null ? '' : input)
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

/**
 * 去掉标签、压缩空白。
 * @param {string} input
 * @returns {string}
 */
function toPlainText(input) {
  return decodeEntities(String(input == null ? '' : input))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 去掉 URL 末尾的标点残留。
 * @param {string} url
 * @returns {string}
 */
function trimUrlTail(url) {
  return String(url || '')
    .replace(/[,;.]+$/g, '')
    .replace(/[)\]}>]+$/g, '');
}

/**
 * 从 magnet URI 中解析 dn（显示名）参数。
 * @param {string} uri
 * @returns {string}
 */
function parseDisplayName(uri) {
  const queryIndex = uri.indexOf('?');
  if (queryIndex < 0) return '';
  try {
    const params = new URLSearchParams(uri.slice(queryIndex + 1));
    const dn = params.get('dn');
    return dn ? dn.replace(/\s+/g, ' ').trim() : '';
  } catch (_err) {
    return '';
  }
}

/**
 * 抽取体积信息，返回类似 "4.2GB" / "850MB"。
 * @param {string} source
 * @returns {string}
 */
function findSize(source) {
  const match = SIZE_RE.exec(String(source || ''));
  if (!match) return '';
  const unit = SIZE_UNIT_MAP[match[2].toUpperCase()] || match[2].toUpperCase();
  return `${match[1].replace(',', '.')}${unit}`;
}

/**
 * 抽取质量标签。
 * @param {string} source
 * @returns {string[]}
 */
function findTags(source) {
  const value = String(source || '');
  const tags = [];
  for (const rule of TAG_RULES) {
    if (rule.re.test(value) && !tags.includes(rule.tag)) {
      tags.push(rule.tag);
    }
  }
  return tags;
}

/**
 * 提取磁力链接。
 * @param {string} textOrHtml
 * @returns {Array<{uri:string,hash:string,name:string,size:string,tags:string[]}>}
 */
function extractMagnets(textOrHtml) {
  const text = decodeEntities(textOrHtml);
  const results = [];
  const seen = new Set();
  const regex = new RegExp(MAGNET_RE.source, 'gi');
  const matches = Array.from(text.matchAll(regex));

  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    const uri = trimUrlTail(match[0]);
    const hash = match[1].toLowerCase();
    if (seen.has(hash)) continue;
    seen.add(hash);

    const start = match.index || 0;
    const end = start + match[0].length;

    // 上下文窗口左右各 120 字符，并以下一个/上一个磁力链接及表格行/列表项为界，避免串味
    const prevEnd = i > 0 ? matches[i - 1].index + matches[i - 1][0].length : 0;
    const nextStart =
      i + 1 < matches.length ? matches[i + 1].index : text.length;
    let leftRaw = text.slice(Math.max(prevEnd, start - 120), start);
    const lastRowClose = Math.max(
      leftRaw.lastIndexOf('</tr>'),
      leftRaw.lastIndexOf('</li>')
    );
    if (lastRowClose >= 0) leftRaw = leftRaw.slice(lastRowClose + 5);

    let rightRaw = text.slice(end, Math.min(nextStart, end + 120));
    const nextRowClose = [rightRaw.indexOf('</tr>'), rightRaw.indexOf('</li>')]
      .filter((pos) => pos >= 0)
      .sort((a, b) => a - b)[0];
    if (nextRowClose !== undefined) rightRaw = rightRaw.slice(0, nextRowClose);

    const leftText = toPlainText(leftRaw);
    const rightText = toPlainText(rightRaw);
    const context = `${rightText} ${leftText}`.trim();

    const name = parseDisplayName(uri);
    const tagSource = `${name} ${context}`;

    results.push({
      uri,
      hash,
      name,
      size: findSize(name) || findSize(rightText) || findSize(leftText) || '',
      tags: findTags(tagSource),
    });
  }

  return results;
}

/**
 * 提取媒体编号：形如 SSIS-001 / ABP-123，或 FC2-PPV-1234567。
 * 统一转大写，去重，最多 6 个。
 * @param {string} text
 * @returns {string[]}
 */
function extractCodes(text) {
  const source = String(text == null ? '' : text);
  const results = [];
  const seen = new Set();

  const add = (code) => {
    const normalized = String(code || '').toUpperCase();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    results.push(normalized);
  };

  // 先处理 FC2 系列，避免其被通用编号规则二次命中
  const fc2Regex = /\bFC2[-_ ]?PPV[-_ ]?(\d{5,8})\b/gi;
  const blanked = source.replace(fc2Regex, (all, digits) => {
    add(`FC2-PPV-${digits}`);
    return ' '.repeat(all.length);
  });

  const genericRegex = /\b[A-Za-z]{2,6}-\d{2,5}\b/g;
  for (const match of blanked.matchAll(genericRegex)) {
    const upper = match[0].toUpperCase();
    if (/^(?:UTF|ISO|SHA|MD|HTTP|TLS|AES|RSA|IPV)-/.test(upper)) continue;
    add(upper);
  }

  return results.slice(0, 6);
}

/**
 * 提取 http/https 的 .mp4 / .m3u8 播放直链。
 * @param {string} textOrHtml
 * @returns {string[]}
 */
function extractStreams(textOrHtml) {
  const text = decodeEntities(textOrHtml);
  const results = [];
  const seen = new Set();
  const regex = new RegExp(URL_RE.source, 'gi');

  for (const match of text.matchAll(regex)) {
    const candidate = trimUrlTail(match[0]);
    if (!candidate) continue;

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch (_err) {
      continue;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    if (!/\.(?:mp4|m3u8)$/i.test(parsed.pathname)) continue;

    const url = parsed.toString();
    if (seen.has(url)) continue;
    seen.add(url);
    results.push(url);
  }

  return results;
}

/**
 * 判断是否为已知公开网盘 / 频道外链域名。
 * @param {string} hostname
 * @returns {boolean}
 */
function isExternalHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;

  if (host === 'pan.quark.cn' || host.endsWith('.pan.quark.cn')) return true;
  if (host === 't.me' || host.endsWith('.t.me') || host === 'telegram.me') return true;
  if (host === 'mypikpak.com' || host.endsWith('.mypikpak.com')) return true;
  if (host === 'mega.nz' || host.endsWith('.mega.nz')) return true;
  if (
    host === 'alipan.com' ||
    host.endsWith('.alipan.com') ||
    host.endsWith('aliyundrive.com')
  ) {
    return true;
  }

  return false;
}

/**
 * 提取公开外链（夸克网盘 / PikPak / Telegram 等）。
 * @param {string} textOrHtml
 * @returns {Array<{url:string,label:string}>}
 */
function extractExternalLinks(textOrHtml) {
  const text = decodeEntities(textOrHtml);
  const labels = new Map();
  const results = [];
  const seen = new Set();

  const push = (rawUrl, label) => {
    const candidate = trimUrlTail(String(rawUrl || '').trim());
    if (!candidate) return;

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch (_err) {
      return;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    if (!isExternalHost(parsed.hostname)) return;

    const url = parsed.toString();
    const labelText = String(label || '').trim();
    if (!labels.has(url) && labelText) labels.set(url, labelText);

    if (seen.has(url)) {
      const index = results.findIndex((item) => item.url === url);
      if (index >= 0 && !results[index].label && labelText) {
        results[index].label = labelText;
      }
      return;
    }

    seen.add(url);
    results.push({ url, label: labelText || labels.get(url) || parsed.hostname });
  };

  // 优先从 <a> 标签里拿锚文本作为 label
  const anchorRegex = new RegExp(ANCHOR_RE.source, 'gi');
  for (const match of text.matchAll(anchorRegex)) {
    const href = match[1] || match[2] || match[3] || '';
    const label = toPlainText(match[4]).slice(0, 80);
    push(href, label);
  }

  // 再兜底扫描裸链接
  const urlRegex = new RegExp(URL_RE.source, 'gi');
  for (const match of text.matchAll(urlRegex)) {
    push(match[0], '');
  }

  return results;
}

module.exports = {
  extractMagnets,
  extractCodes,
  extractStreams,
  extractExternalLinks,
};
