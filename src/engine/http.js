'use strict';

/**
 * MagnetBox 网络层（CommonJS / Node 24 + Electron Renderer 兼容）
 * 仅允许 http / https，提供 URL 校验、相对链接解析与带体积上限的文本抓取。
 */

const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_MAX_BYTES = 3 * 1024 * 1024;

const DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36';

const DEFAULT_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

/**
 * 校验并规范化 URL，仅接受 http: / https:。
 * @param {string} raw
 * @returns {string} 规范化后的 URL 字符串
 * @throws {Error} 非法或非 http(s) 时抛错
 */
function validateHttpUrl(raw) {
  if (typeof raw !== 'string') {
    throw new Error('URL 必须是字符串');
  }
  const value = raw.trim();
  if (!value) {
    throw new Error('URL 不能为空');
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch (_err) {
    throw new Error(`非法 URL：${value}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 协议：${parsed.protocol || 'unknown'}`);
  }
  if (!parsed.hostname) {
    throw new Error(`URL 缺少主机名：${value}`);
  }

  return parsed.toString();
}

/**
 * 把相对路径 / 协议相对链接（//host）补全成合法的 http(s) URL。
 * 失败时返回空字符串，不抛错。
 * @param {string} base 基准 URL
 * @param {string} raw 相对或绝对链接
 * @returns {string}
 */
function resolveRelativeUrl(base, raw) {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value) return '';

  try {
    const baseUrl = validateHttpUrl(base);
    const resolved = new URL(value, baseUrl);
    return validateHttpUrl(resolved.toString());
  } catch (_err) {
    return '';
  }
}

/**
 * 选择 fetch 实现：显式传入 > Electron net.fetch > 全局 fetch。
 * @param {Function} [fetchImpl]
 * @returns {Function}
 */
function resolveFetch(fetchImpl) {
  if (typeof fetchImpl === 'function') return fetchImpl;

  if (process.versions && process.versions.electron) {
    try {
      const electron = require('electron');
      const net = electron && electron.net;
      if (net && typeof net.fetch === 'function') {
        return net.fetch.bind(net);
      }
    } catch (_err) {
      // Electron 主进程外或 net 不可用时回退到全局 fetch
    }
  }

  if (typeof globalThis.fetch === 'function') {
    return globalThis.fetch.bind(globalThis);
  }

  throw new Error('当前运行环境没有可用的 fetch 实现');
}

/**
 * 把 fetch 返回的分块统一转成 Buffer。
 * @param {*} chunk
 * @returns {Buffer}
 */
function chunkToBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return Buffer.from(String(chunk));
}

/**
 * 从 content-type 里取字符集，用 TextDecoder 解码（失败回退 UTF-8）。
 * @param {Buffer} buffer
 * @param {string} contentType
 * @returns {string}
 */
function decodeBuffer(buffer, contentType) {
  const match = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || '');
  const charset = match ? match[1].toLowerCase() : 'utf-8';

  try {
    return new TextDecoder(charset, { fatal: false }).decode(buffer);
  } catch (_err) {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
    } catch (_err2) {
      return buffer.toString('utf8');
    }
  }
}

/**
 * 读取响应体，超过 maxBytes 时截断并取消流。
 * @param {Response} res
 * @param {number} maxBytes
 * @param {string} contentType
 * @returns {Promise<string>}
 */
async function readBodyText(res, maxBytes, contentType) {
  if (!res) return '';

  // 没有可读流时退化为 text()（按字符截断兜底）
  if (!res.body || typeof res.body.getReader !== 'function') {
    if (typeof res.text === 'function') {
      const full = await res.text();
      return typeof full === 'string' ? full.slice(0, maxBytes) : '';
    }
    return '';
  }

  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  let finished = false;

  try {
    while (!finished) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      const buffer = chunkToBuffer(value);
      const remaining = maxBytes - received;

      if (buffer.length > remaining) {
        if (remaining > 0) chunks.push(buffer.subarray(0, remaining));
        received = maxBytes;
        finished = true;
        try {
          await reader.cancel('maxBytes exceeded');
        } catch (_err) {
          // 流可能已关闭，忽略
        }
        break;
      }

      chunks.push(buffer);
      received += buffer.length;
      if (received >= maxBytes) {
        finished = true;
        try {
          await reader.cancel('maxBytes reached');
        } catch (_err) {
          // 忽略
        }
        break;
      }
    }
  } finally {
    if (!finished) {
      try {
        reader.releaseLock();
      } catch (_err) {
        // 忽略
      }
    }
  }

  return decodeBuffer(Buffer.concat(chunks), contentType);
}

/**
 * 抓取文本资源。
 * @param {string} url
 * @param {object} [options]
 * @param {number} [options.timeoutMs=12000]
 * @param {number} [options.maxBytes=3MB]
 * @param {string} [options.userAgent]
 * @param {object} [options.headers]
 * @param {Function} [options.fetchImpl]
 * @returns {Promise<{ok:boolean,status:number,url:string,text:string,contentType:string}>}
 */
async function fetchText(url, options = {}) {
  const target = validateHttpUrl(url);

  const opts = options && typeof options === 'object' ? options : {};
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Number(opts.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const maxBytes =
    Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Number(opts.maxBytes)
      : DEFAULT_MAX_BYTES;

  const fetchImpl = resolveFetch(opts.fetchImpl);

  const headers = Object.assign(
    {
      'User-Agent': opts.userAgent || DESKTOP_USER_AGENT,
      Accept: DEFAULT_ACCEPT,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    opts.headers && typeof opts.headers === 'object' ? opts.headers : {}
  );

  const controller =
    typeof AbortController === 'function' ? new AbortController() : null;
  const signal = controller ? controller.signal : undefined;

  let timer = null;

  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`请求超时（${timeoutMs}ms）`);
      if (controller) {
        try {
          controller.abort(error);
        } catch (_err) {
          // 忽略
        }
      }
      reject(error);
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  // 避免 timeout 抢占后出现未处理的 rejection
  timeoutPromise.catch(() => {});

  try {
    const res = await Promise.race([
      fetchImpl(target, {
        method: 'GET',
        redirect: 'follow',
        headers,
        signal,
      }),
      timeoutPromise,
    ]);

    if (!res) {
      throw new Error('请求未返回响应');
    }

    const status = Number(res.status) || 0;
    const ok =
      typeof res.ok === 'boolean' ? res.ok : status >= 200 && status < 300;
    const contentType =
      res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('content-type') || ''
        : '';
    const finalUrl = typeof res.url === 'string' && res.url ? res.url : target;

    const text = await Promise.race([
      readBodyText(res, maxBytes, contentType),
      timeoutPromise,
    ]);

    return { ok, status, url: finalUrl, text, contentType };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  validateHttpUrl,
  resolveRelativeUrl,
  fetchText,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_BYTES,
  DESKTOP_USER_AGENT,
};
