'use strict';

/**
 * MagnetBox 本地存储层（CommonJS）
 *
 * 只依赖 Node 内置模块（fs / path / crypto）与引擎适配层，负责：
 *  - sources.json   ：公开数据源配置
 *  - favorites.json ：收藏条目
 *  - history.json   ：检索历史（最多保留最近 200 条）
 *  - settings.json  ：应用设置与本地 PIN（仅保存 scrypt 哈希 + 盐）
 *
 * 所有写入均为原子落盘：先写同目录临时文件，再 rename 覆盖目标文件；
 * 文件权限 0o600，数据目录权限 0o700。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeSource, validateSourcePack } = require('./engine/adapters');

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_HISTORY = 200;
const DEFAULT_HISTORY_LIMIT = 100;
const PIN_HASH_BYTES = 64;
const PIN_SALT_BYTES = 16;
const PIN_PATTERN = /^\d{4,8}$/;
const PROXY_MODES = new Set(['system', 'direct', 'custom']);

const DEFAULT_SETTINGS = {
  proxyMode: 'system',
  proxyUrl: '',
  blurCovers: false,
  subscriptionUrl: '',
  autoFetchDetails: true,
  cleanMode: false,
  pinHash: '',
  pinSalt: '',
};

function clone(value) {
  if (value == null) return value;
  return JSON.parse(JSON.stringify(value));
}

/**
 * 判断字符串是否为合法的 http/https URL。
 * @param {string} value
 * @returns {boolean}
 */
function isHttpUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_err) {
    return false;
  }
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    Boolean(parsed.hostname)
  );
}

function dedupeById(list) {
  const map = new Map();
  for (const item of list) map.set(String(item.id), item);
  return Array.from(map.values());
}

/**
 * 创建存储实例。
 * @param {string} [dataDir] 数据目录，默认取 MAGNETBOX_DATA_DIR 或 <cwd>/.data
 * @returns {object}
 */
function createStorage(dataDir) {
  const dir = path.resolve(
    dataDir || process.env.MAGNETBOX_DATA_DIR || path.join(process.cwd(), '.data')
  );

  function ensureDir() {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    try {
      // mkdir 的 mode 仅对新建目录生效，这里补齐已存在目录的权限。
      fs.chmodSync(dir, DIR_MODE);
    } catch (_err) {
      // 某些平台/文件系统不支持 chmod，忽略即可。
    }
  }

  /**
   * 原子写入 JSON：临时文件 + rename，权限固定 0o600。
   */
  function writeJson(fileName, value) {
    ensureDir();
    const target = path.join(dir, fileName);
    const tmp = path.join(
      dir,
      `.${fileName}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    );
    const payload = `${JSON.stringify(value, null, 2)}\n`;

    let fd = null;
    try {
      fd = fs.openSync(tmp, 'wx', FILE_MODE);
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;

      fs.chmodSync(tmp, FILE_MODE);
      fs.renameSync(tmp, target);
      fs.chmodSync(target, FILE_MODE);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch (_closeErr) {
          /* noop */
        }
      }
      try {
        fs.unlinkSync(tmp);
      } catch (_unlinkErr) {
        /* noop */
      }
      throw err;
    }
  }

  function readJson(fileName, fallback) {
    const target = path.join(dir, fileName);
    let text;
    try {
      text = fs.readFileSync(target, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return clone(fallback);
      throw err;
    }
    if (!text.trim()) return clone(fallback);
    return JSON.parse(text);
  }

  /* ---------------------------------------------------------------- */
  /* sources                                                          */
  /* ---------------------------------------------------------------- */

  function readSourceList() {
    const data = readJson('sources.json', { schemaVersion: 1, sources: [] });
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.sources)) return data.sources;
    return [];
  }

  function persistSources(list) {
    writeJson('sources.json', { schemaVersion: 1, sources: list });
  }

  function getSources() {
    return clone(readSourceList());
  }

  /**
   * 覆盖保存数据源列表（逐项规范化并按 id 去重）。
   * @param {object[]} list
   * @returns {object[]}
   */
  function saveSources(list) {
    if (!Array.isArray(list)) {
      throw new TypeError('saveSources 需要数组');
    }
    const sources = dedupeById(
      list.map((raw, index) => {
        try {
          return normalizeSource(raw);
        } catch (err) {
          throw new Error(`sources[${index}] 无效：${err.message}`);
        }
      })
    );
    persistSources(sources);
    return clone(sources);
  }

  function normalizeIncoming(input) {
    if (Array.isArray(input)) {
      return input.map((raw, index) => {
        try {
          return normalizeSource(raw);
        } catch (err) {
          throw new Error(`sources[${index}] 无效：${err.message}`);
        }
      });
    }

    if (!input || typeof input !== 'object') {
      throw new Error('源包必须是对象或数组');
    }

    if (Array.isArray(input.sources)) {
      if (input.schemaVersion === 1) {
        return validateSourcePack(input).sources;
      }
      return input.sources.map((raw, index) => {
        try {
          return normalizeSource(raw);
        } catch (err) {
          throw new Error(`sources[${index}] 无效：${err.message}`);
        }
      });
    }

    // 单条数据源
    return [normalizeSource(input)];
  }

  /**
   * 导入源包（对象或数组），按 id 合并：已存在则更新，不存在则追加。
   * @param {object|object[]} packOrArray
   * @returns {{added:number, updated:number, total:number, sources:object[]}}
   */
  function importSourcePack(packOrArray) {
    const incoming = dedupeById(normalizeIncoming(packOrArray));

    const current = readSourceList()
      .map((raw) => {
        try {
          return normalizeSource(raw);
        } catch (_err) {
          return null;
        }
      })
      .filter(Boolean);

    const merged = new Map(current.map((source) => [source.id, source]));
    let added = 0;
    let updated = 0;

    for (const source of incoming) {
      if (merged.has(source.id)) updated += 1;
      else added += 1;
      merged.set(source.id, source);
    }

    const sources = Array.from(merged.values());
    persistSources(sources);

    const result = {
      added,
      updated,
      total: sources.length,
      sources: clone(sources),
    };

    // 源包顶层若携带合法订阅地址，透传到返回值，供调用方决定是否持久化。
    if (
      packOrArray &&
      typeof packOrArray === 'object' &&
      !Array.isArray(packOrArray) &&
      typeof packOrArray.subscriptionUrl === 'string'
    ) {
      const subscriptionUrl = packOrArray.subscriptionUrl.trim();
      if (isHttpUrl(subscriptionUrl)) result.subscriptionUrl = subscriptionUrl;
    }

    // 源包顶层显式要求隐匿源管理模式时透传，供调用方持久化到设置。
    if (
      packOrArray &&
      typeof packOrArray === 'object' &&
      !Array.isArray(packOrArray) &&
      packOrArray.cleanMode === true
    ) {
      result.cleanMode = true;
    }

    return result;
  }

  /**
   * 设置某个数据源的启用状态；enabled 省略时取反。
   * @param {string} id
   * @param {boolean} [enabled]
   * @returns {object|null} 更新后的数据源，找不到返回 null
   */
  function toggleSource(id, enabled) {
    const key = String(id);
    const list = readSourceList();
    const index = list.findIndex((source) => String(source && source.id) === key);
    if (index === -1) return null;

    const nextEnabled =
      enabled === undefined ? !list[index].enabled : Boolean(enabled);
    list[index] = Object.assign({}, list[index], { enabled: nextEnabled });
    persistSources(list);
    return clone(list[index]);
  }

  /**
   * 删除数据源。
   * @param {string} id
   * @returns {boolean} 是否实际删除
   */
  function deleteSource(id) {
    const key = String(id);
    const list = readSourceList();
    const next = list.filter((source) => String(source && source.id) !== key);
    if (next.length === list.length) return false;
    persistSources(next);
    return true;
  }

  /**
   * 导出当前数据源为可分享的源包。
   * @param {string} [name]
   * @returns {{schemaVersion:1, name:string, exportedAt:string, sources:object[]}}
   */
  function exportSourcePack(name) {
    const packName =
      typeof name === 'string' && name.trim() ? name.trim() : 'MagnetBox Sources';
    return {
      schemaVersion: 1,
      name: packName,
      exportedAt: new Date().toISOString(),
      sources: getSources(),
    };
  }

  /* ---------------------------------------------------------------- */
  /* favorites                                                        */
  /* ---------------------------------------------------------------- */

  function readFavorites() {
    const data = readJson('favorites.json', { items: [] });
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.items)) return data.items;
    return [];
  }

  function persistFavorites(list) {
    writeJson('favorites.json', { items: list });
  }

  function getFavorites() {
    return clone(readFavorites());
  }

  /**
   * 添加收藏；同 id 视为更新并置顶。
   * @param {object} item
   * @returns {object}
   */
  function addFavorite(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new TypeError('收藏项必须是对象');
    }
    const id = String(item.id == null ? '' : item.id);
    if (!id) throw new Error('收藏项缺少 id');

    const entry = Object.assign({}, clone(item), {
      id,
      addedAt: item.addedAt || new Date().toISOString(),
    });

    const list = readFavorites().filter(
      (favorite) => String(favorite && favorite.id) !== id
    );
    list.unshift(entry);
    persistFavorites(list);
    return clone(entry);
  }

  /**
   * 删除收藏。
   * @param {string} id
   * @returns {boolean}
   */
  function removeFavorite(id) {
    const key = String(id);
    const list = readFavorites();
    const next = list.filter((favorite) => String(favorite && favorite.id) !== key);
    if (next.length === list.length) return false;
    persistFavorites(next);
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* history                                                          */
  /* ---------------------------------------------------------------- */

  function readHistory() {
    const data = readJson('history.json', { items: [] });
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.items)) return data.items;
    return [];
  }

  function persistHistory(list) {
    writeJson('history.json', { items: list });
  }

  /**
   * 读取最近历史（新→旧）。
   * @param {number} [limit=100]
   * @returns {object[]}
   */
  function getHistory(limit = DEFAULT_HISTORY_LIMIT) {
    const size = Number.isFinite(limit)
      ? Math.max(0, Math.floor(limit))
      : DEFAULT_HISTORY_LIMIT;
    return clone(readHistory().slice(0, size));
  }

  /**
   * 追加一条历史，保留最近 200 条。
   * @param {object} entry
   * @returns {object}
   */
  function addHistory(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError('历史条目必须是对象');
    }
    const record = Object.assign({}, clone(entry), {
      createdAt: entry.createdAt || new Date().toISOString(),
    });
    const list = [record].concat(readHistory()).slice(0, MAX_HISTORY);
    persistHistory(list);
    return clone(record);
  }

  /**
   * 清空历史。
   * @returns {boolean}
   */
  function clearHistory() {
    persistHistory([]);
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* settings                                                         */
  /* ---------------------------------------------------------------- */

  function readSettings() {
    const data = readJson('settings.json', DEFAULT_SETTINGS);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return clone(DEFAULT_SETTINGS);
    }
    return Object.assign({}, DEFAULT_SETTINGS, data);
  }

  function persistSettings(settings) {
    writeJson('settings.json', settings);
  }

  /**
   * 对外设置视图：绝不包含 pinHash / pinSalt。
   * @returns {{proxyMode:string, proxyUrl:string, blurCovers:boolean, subscriptionUrl:string, autoFetchDetails:boolean, cleanMode:boolean, hasPin:boolean}}
   */
  function getSettings() {
    const settings = readSettings();
    return {
      proxyMode: settings.proxyMode,
      proxyUrl: settings.proxyUrl || '',
      blurCovers: Boolean(settings.blurCovers),
      subscriptionUrl: settings.subscriptionUrl || '',
      autoFetchDetails: Boolean(settings.autoFetchDetails),
      cleanMode: Boolean(settings.cleanMode),
      hasPin: Boolean(settings.pinHash && settings.pinSalt),
    };
  }

  /**
   * 更新设置（仅接受已知字段，PIN 字段不会被覆盖）。
   * @param {object} patch
   * @returns {object} 更新后的对外设置
   */
  function updateSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new TypeError('设置补丁必须是对象');
    }

    const next = readSettings();

    if (Object.prototype.hasOwnProperty.call(patch, 'proxyMode')) {
      const mode = String(patch.proxyMode);
      if (!PROXY_MODES.has(mode)) {
        throw new Error(`proxyMode 必须是 system/direct/custom，当前为 ${mode}`);
      }
      next.proxyMode = mode;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'proxyUrl')) {
      next.proxyUrl = String(patch.proxyUrl == null ? '' : patch.proxyUrl).trim();
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'blurCovers')) {
      next.blurCovers = Boolean(patch.blurCovers);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'subscriptionUrl')) {
      const raw = String(
        patch.subscriptionUrl == null ? '' : patch.subscriptionUrl
      ).trim();
      if (!raw) {
        next.subscriptionUrl = '';
      } else {
        if (!isHttpUrl(raw)) {
          throw new Error(`subscriptionUrl 必须是合法的 http/https URL：${raw}`);
        }
        next.subscriptionUrl = raw;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'autoFetchDetails')) {
      next.autoFetchDetails = Boolean(patch.autoFetchDetails);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'cleanMode')) {
      next.cleanMode = Boolean(patch.cleanMode);
    }

    // 保留现有 PIN，忽略补丁中的 pinHash / pinSalt。
    next.pinHash = next.pinHash || '';
    next.pinSalt = next.pinSalt || '';

    persistSettings(next);
    return getSettings();
  }

  /**
   * 设置 PIN（4-8 位数字）；传空串清除 PIN。
   * @param {string} pin
   * @returns {object} 更新后的对外设置
   */
  function setPin(pin) {
    const settings = readSettings();

    if (pin === '') {
      settings.pinHash = '';
      settings.pinSalt = '';
      persistSettings(settings);
      return getSettings();
    }

    const text = String(pin == null ? '' : pin);
    if (!PIN_PATTERN.test(text)) {
      throw new Error('PIN 必须为 4-8 位数字');
    }

    const salt = crypto.randomBytes(PIN_SALT_BYTES);
    const hash = crypto.scryptSync(text, salt, PIN_HASH_BYTES);

    settings.pinHash = hash.toString('hex');
    settings.pinSalt = salt.toString('hex');
    persistSettings(settings);
    return getSettings();
  }

  /**
   * 校验 PIN（常数时间比较）。
   * @param {string} pin
   * @returns {boolean}
   */
  function verifyPin(pin) {
    const settings = readSettings();
    if (!settings.pinHash || !settings.pinSalt) return false;

    const text = String(pin == null ? '' : pin);
    if (!PIN_PATTERN.test(text)) return false;

    let expected;
    let salt;
    try {
      expected = Buffer.from(settings.pinHash, 'hex');
      salt = Buffer.from(settings.pinSalt, 'hex');
    } catch (_err) {
      return false;
    }
    if (!expected.length || !salt.length) return false;

    let actual;
    try {
      actual = crypto.scryptSync(text, salt, expected.length);
    } catch (_err) {
      return false;
    }
    if (actual.length !== expected.length) return false;

    return crypto.timingSafeEqual(actual, expected);
  }

  return {
    dataDir: dir,
    getSources,
    saveSources,
    importSourcePack,
    toggleSource,
    deleteSource,
    exportSourcePack,
    getFavorites,
    addFavorite,
    removeFavorite,
    getHistory,
    addHistory,
    clearHistory,
    getSettings,
    updateSettings,
    setPin,
    verifyPin,
  };
}

module.exports = { createStorage };
