'use strict';

/**
 * MagnetBox Electron 主进程（CommonJS）
 *
 * 本文件同时承担两个职责：
 *  1. 在真实 Electron 环境中创建窗口、注册受限 IPC、应用代理与安全基线；
 *  2. 在普通 Node 进程（如 `node --test`）中只导出纯逻辑函数，便于单元测试。
 *
 * 注意：在普通 Node 进程中 `require("electron")` 只会返回 Electron 可执行文件路径
 * 字符串，因此所有 Electron 相关初始化都以 `electron.app` 是否存在为开关。
 */

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { createStorage } = require('./storage');
const { fetchText, validateHttpUrl } = require('./engine/http');
const runner = require('./engine/runner');

/* ------------------------------------------------------------------ */
/* 纯逻辑：外部协议白名单                                               */
/* ------------------------------------------------------------------ */

const ALLOWED_EXTERNAL_PROTOCOLS = Object.freeze(['http:', 'https:', 'magnet:']);
const ALLOWED_EXTERNAL_PROTOCOL_SET = new Set(ALLOWED_EXTERNAL_PROTOCOLS);

/**
 * 校验外部唤起链接，仅允许 http / https / magnet。
 * @param {string} raw
 * @returns {string} 去空格后的原始链接（保持 magnet 原样，避免 query 被重编码）
 * @throws {Error} 非法或协议不在白名单时抛错
 */
function validateExternalUrl(raw) {
  if (typeof raw !== 'string') {
    throw new Error('外部链接必须是字符串');
  }
  const value = raw.trim();
  if (!value) {
    throw new Error('外部链接不能为空');
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch (_err) {
    throw new Error(`非法外部链接：${value}`);
  }

  if (!ALLOWED_EXTERNAL_PROTOCOL_SET.has(parsed.protocol)) {
    throw new Error(`不允许的外部协议：${parsed.protocol || 'unknown'}`);
  }

  // http / https 必须有主机名；magnet 无需主机名。
  if (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    !parsed.hostname
  ) {
    throw new Error(`URL 缺少主机名：${value}`);
  }

  return value;
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：代理配置                                                     */
/* ------------------------------------------------------------------ */

const PROXY_URL_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks5:']);

/**
 * 根据应用设置生成 Electron `session.setProxy` 所需的配置对象。
 *
 *  - direct -> { mode: "direct" }
 *  - system -> { mode: "system" }
 *  - custom -> { mode: "fixed_servers", proxyRules: normalizedUrl }
 *
 * @param {{proxyMode?:string, proxyUrl?:string}} settings
 * @returns {{mode:string, proxyRules?:string}}
 * @throws {Error} custom 模式下 proxyUrl 非法时抛错
 */
function buildProxyConfig(settings) {
  const src = settings && typeof settings === 'object' ? settings : {};
  const mode = String(src.proxyMode || 'system');

  if (mode === 'direct') return { mode: 'direct' };
  if (mode === 'system') return { mode: 'system' };

  if (mode === 'custom') {
    const raw = String(src.proxyUrl == null ? '' : src.proxyUrl).trim();
    if (!raw) {
      throw new Error('自定义代理需要填写 proxyUrl');
    }

    let parsed;
    try {
      parsed = new URL(raw);
    } catch (_err) {
      throw new Error(`非法代理地址：${raw}`);
    }

    if (!PROXY_URL_PROTOCOLS.has(parsed.protocol)) {
      throw new Error(
        `代理地址仅支持 http/https/socks4/socks5：${parsed.protocol || 'unknown'}`
      );
    }
    if (!parsed.hostname) {
      throw new Error(`代理地址缺少主机名：${raw}`);
    }

    // 只保留 `协议//主机:端口`，去掉可能存在的路径与末尾斜杠。
    const proxyRules = `${parsed.protocol}//${parsed.host}`;
    return { mode: 'fixed_servers', proxyRules };
  }

  throw new Error(`未知代理模式：${mode}`);
}

/**
 * 将设置应用到指定 session。非法自定义代理回退为直连，避免启动失败。
 * @param {{setProxy?:Function}} ses
 * @param {{proxyMode?:string, proxyUrl?:string}} settings
 * @returns {Promise<{mode:string, proxyRules?:string}>} 实际应用的配置
 */
async function applyProxySettings(ses, settings) {
  let config;
  try {
    config = buildProxyConfig(settings);
  } catch (_err) {
    config = { mode: 'direct' };
  }

  if (ses && typeof ses.setProxy === 'function') {
    const applied =
      config.mode === 'fixed_servers'
        ? { ...config, proxyBypassRules: 'localhost,127.0.0.1,<local>' }
        : config;
    await ses.setProxy(applied);
  }
  return config;
}


/* ------------------------------------------------------------------ */
/* 纯逻辑：随包预置源与订阅同步                                          */
/* ------------------------------------------------------------------ */

const PRESET_FILE_NAME = 'preset-sources.json';

/**
 * 判断字符串是否为合法的 http/https URL。
 * @param {string} value
 * @returns {boolean}
 */
function isHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    validateHttpUrl(value);
    return true;
  } catch (_err) {
    return false;
  }
}

/**
 * 若可执行文件位于 macOS `.app/Contents/MacOS/` 内，返回 `.app` 的同级目录。
 * 纯路径判断，不依赖 process.platform，便于跨平台测试。
 * @param {string} exePath
 * @returns {string|null}
 */
function resolveMacAppSiblingDir(exePath) {
  if (typeof exePath !== 'string' || !exePath) return null;
  const normalized = path.normalize(exePath);
  const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`;
  const index = normalized.indexOf(marker);
  if (index === -1) return null;

  const appDir = normalized.slice(0, index);
  if (!appDir.toLowerCase().endsWith('.app')) return null;
  return path.dirname(appDir);
}

/**
 * 按优先级生成候选的 preset-sources.json 路径（去重、绝对化）。
 * @param {{envPath?:string, exePath?:string, resourcesPath?:string}} [opts]
 * @returns {string[]}
 */
function resolvePresetPaths(opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const candidates = [];

  function push(candidate) {
    if (typeof candidate !== 'string' || !candidate.trim()) return;
    const resolved = path.resolve(candidate.trim());
    if (!candidates.includes(resolved)) candidates.push(resolved);
  }

  // 1) 显式环境变量或调用方传入的完整文件路径。
  if (options.envPath) push(options.envPath);
  else if (process.env.MAGNETBOX_PRESET_FILE) {
    push(process.env.MAGNETBOX_PRESET_FILE);
  }

  // 2) 可执行文件所在目录；macOS .app 包内时额外探测 .app 同级目录。
  if (options.exePath) {
    push(path.join(path.dirname(options.exePath), PRESET_FILE_NAME));
    const sibling = resolveMacAppSiblingDir(options.exePath);
    if (sibling) push(path.join(sibling, PRESET_FILE_NAME));
  }

  // 3) Electron 资源目录。
  const resourcesPath =
    options.resourcesPath ||
    (typeof process.resourcesPath === 'string' ? process.resourcesPath : '');
  if (resourcesPath) push(path.join(resourcesPath, PRESET_FILE_NAME));

  // 4) 项目根目录与打包额外资源目录。
  push(path.join(__dirname, '..', PRESET_FILE_NAME));
  push(path.join(__dirname, '..', 'build', 'extra', PRESET_FILE_NAME));

  return candidates;
}

/**
 * 仅在数据源为空时，导入第一个存在且非空的预置源包。
 * 解析或导入失败只记录警告，不阻塞启动。
 * @param {object} storageInstance
 * @param {string[]} candidatePaths
 * @returns {{imported:boolean, filePath?:string, added?:number}}
 */
function loadPresetIfEmpty(storageInstance, candidatePaths) {
  if (!storageInstance || typeof storageInstance.getSources !== 'function') {
    throw new TypeError('loadPresetIfEmpty 需要存储实例');
  }

  if (storageInstance.getSources().length > 0) {
    return { imported: false };
  }

  const paths = Array.isArray(candidatePaths) ? candidatePaths : [];
  let target = null;

  for (const candidate of paths) {
    if (typeof candidate !== 'string' || !candidate) continue;
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      const text = fs.readFileSync(candidate, 'utf8');
      if (!text.trim()) continue;
      target = candidate;
      break;
    } catch (_err) {
      // 不存在或不可读，尝试下一个候选。
    }
  }

  if (!target) return { imported: false };

  let pack;
  try {
    pack = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (err) {
    console.warn(`[preset] 预置源包解析失败（${target}）：${err.message}`);
    return { imported: false };
  }

  try {
    const result = storageInstance.importSourcePack(pack);

    if (
      pack &&
      typeof pack === 'object' &&
      !Array.isArray(pack) &&
      storageInstance.getSettings
    ) {
      const subscriptionUrl =
        typeof pack.subscriptionUrl === 'string' ? pack.subscriptionUrl.trim() : '';
      const current = storageInstance.getSettings();
      if (isHttpUrl(subscriptionUrl) && !current.subscriptionUrl) {
        storageInstance.updateSettings({ subscriptionUrl });
      }
    }

    // 预置源包要求隐匿源管理模式时，首次启动自动开启。
    if (
      pack &&
      typeof pack === 'object' &&
      !Array.isArray(pack) &&
      pack.cleanMode === true &&
      typeof storageInstance.updateSettings === 'function'
    ) {
      storageInstance.updateSettings({ cleanMode: true });
    }

    return { imported: true, filePath: target, added: result.added };
  } catch (err) {
    console.warn(`[preset] 预置源包导入失败（${target}）：${err.message}`);
    return { imported: false };
  }
}

/**
 * 拉取远程订阅源包并合并到本地；可顺带保存订阅地址。
 * @param {object} storageInstance
 * @param {string} [rawUrl] 显式订阅地址；省略时使用设置中的 subscriptionUrl
 * @param {{fetchImpl?:Function}} [opts]
 * @returns {Promise<{ok:true, url:string, added:number, updated:number, total:number, sources:object[]}>}
 */
async function syncSubscriptionPack(storageInstance, rawUrl, opts) {
  if (!storageInstance || typeof storageInstance.importSourcePack !== 'function') {
    throw new TypeError('syncSubscriptionPack 需要存储实例');
  }

  const options = opts && typeof opts === 'object' ? opts : {};
  const providedUrl = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : '';
  const settings = storageInstance.getSettings();

  let target = providedUrl || String(settings.subscriptionUrl || '').trim();
  if (!target) {
    throw new Error('未配置订阅地址 subscriptionUrl');
  }
  target = validateHttpUrl(target);

  const res = await fetchText(target, {
    timeoutMs: 12000,
    fetchImpl: options.fetchImpl,
  });
  if (!res.ok) {
    throw new Error(`拉取订阅源包失败：HTTP ${res.status}`);
  }

  let pack;
  try {
    pack = JSON.parse(res.text);
  } catch (err) {
    throw new Error(`订阅源包 JSON 解析失败：${err.message}`);
  }

  const result = storageInstance.importSourcePack(pack);

  // 显式传入地址时总是保存；否则采用源包内自带的新地址。
  let nextSubscriptionUrl = providedUrl ? target : '';
  if (
    !nextSubscriptionUrl &&
    pack &&
    typeof pack === 'object' &&
    !Array.isArray(pack) &&
    typeof pack.subscriptionUrl === 'string'
  ) {
    const fromPack = pack.subscriptionUrl.trim();
    if (isHttpUrl(fromPack)) nextSubscriptionUrl = fromPack;
  }
  if (nextSubscriptionUrl) {
    storageInstance.updateSettings({ subscriptionUrl: nextSubscriptionUrl });
  }

  return {
    ok: true,
    url: target,
    added: result.added,
    updated: result.updated,
    total: result.total,
    sources: result.sources,
  };
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：PIN 锁闸门                                                   */
/* ------------------------------------------------------------------ */

const LOCK_EXEMPT_CHANNELS = Object.freeze([
  'app:status',
  'auth:unlock',
  'auth:lock',
]);
const LOCKED_ERROR_MESSAGE = '应用已锁定，请先输入 PIN 解锁';

/**
 * 创建 PIN 锁闸门，作为主进程中「是否放行某个通道」的唯一判定来源。
 *
 * @param {boolean|{locked?:boolean, exemptChannels?:string[]}} [initial=false]
 * @returns {{
 *   isLocked:()=>boolean,
 *   setLocked:(value:boolean)=>boolean,
 *   isExempt:(channel:string)=>boolean,
 *   allow:(channel:string)=>boolean,
 *   assert:(channel:string)=>true
 * }}
 */
function createPinGate(initial) {
  let locked;
  let exempt;

  if (initial && typeof initial === 'object') {
    locked = Boolean(initial.locked);
    exempt = new Set(
      Array.isArray(initial.exemptChannels) ? initial.exemptChannels : LOCK_EXEMPT_CHANNELS
    );
  } else {
    locked = Boolean(initial);
    exempt = new Set(LOCK_EXEMPT_CHANNELS);
  }

  return {
    isLocked() {
      return locked;
    },
    setLocked(value) {
      locked = Boolean(value);
      return locked;
    },
    isExempt(channel) {
      return exempt.has(String(channel == null ? '' : channel));
    },
    allow(channel) {
      return exempt.has(String(channel == null ? '' : channel)) || !locked;
    },
    assert(channel) {
      if (locked && !exempt.has(String(channel == null ? '' : channel))) {
        throw new Error(LOCKED_ERROR_MESSAGE);
      }
      return true;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Electron 运行时                                                     */
/* ------------------------------------------------------------------ */

let electron = null;
try {
  // 普通 Node 进程中，这里得到的是可执行文件路径字符串。
  electron = require('electron');
} catch (_err) {
  electron = null;
}

const hasElectron = Boolean(
  electron && typeof electron === 'object' && electron.app
);

let mainWindow = null;
let storage = null;
let gate = createPinGate(false);

function bootstrapElectron() {
  const {
    app,
    BrowserWindow,
    Menu,
    ipcMain,
    dialog,
    session,
    shell,
    clipboard,
  } = electron;

  const INDEX_PATH = path.join(__dirname, '..', 'web', 'index.html');
  const INDEX_URL = pathToFileURL(INDEX_PATH).href;

  /**
   * 仅放行当前本地 file:// 页面（即 web/index.html），忽略 hash / query。
   */
  function isAllowedNavigation(target) {
    if (typeof target !== 'string' || !target) return false;
    let parsed;
    try {
      parsed = new URL(target);
    } catch (_err) {
      return false;
    }
    if (parsed.protocol !== 'file:') return false;

    let indexUrl;
    try {
      indexUrl = new URL(INDEX_URL);
    } catch (_err) {
      return false;
    }

    try {
      return decodeURIComponent(parsed.pathname) === decodeURIComponent(indexUrl.pathname);
    } catch (_err) {
      return parsed.pathname === indexUrl.pathname;
    }
  }

  function broadcastLockChanged(locked) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win && win.webContents && !win.isDestroyed()) {
        win.webContents.send('auth:lock-changed', { locked });
      }
    }
  }

  function broadcastSourcesUpdated(payload) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win && win.webContents && !win.isDestroyed()) {
        win.webContents.send(
          'sources:updated',
          payload && typeof payload === 'object' ? payload : {}
        );
      }
    }
  }

  function targetWindow() {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && !focused.isDestroyed()) return focused;
    if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
    return null;
  }

  function handleBossKey() {
    const settings = storage.getSettings();
    if (settings.hasPin) {
      gate.setLocked(true);
      broadcastLockChanged(true);
    }
    const win = targetWindow();
    if (win) win.webContents.send('ui:boss-key');
  }

  function createWindow() {
    const win = new BrowserWindow({
      width: 1120,
      height: 760,
      minWidth: 880,
      minHeight: 600,
      show: true,
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    });

    // 禁止一切新窗口 / 弹窗。
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    // 仅允许停留在本地 index.html，阻止跳转到外部 URL。
    win.webContents.on('will-navigate', (event, url) => {
      if (!isAllowedNavigation(url)) {
        event.preventDefault();
      }
    });

    win.on('closed', () => {
      if (mainWindow === win) mainWindow = null;
    });

    win.loadFile(INDEX_PATH);
    return win;
  }

  function buildMenu() {
    const isMac = process.platform === 'darwin';
    const template = [];

    if (isMac) {
      template.push({
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      });
    }

    // Edit 菜单保证输入框在 macOS 上可使用 Cmd+C/V，同时承载自定义快捷键。
    template.push({
      label: '编辑',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: '聚焦搜索',
          accelerator: 'CmdOrCtrl+F',
          click: () => {
            const win = targetWindow();
            if (win) win.webContents.send('ui:focus-search');
          },
        },
        {
          label: '老板键（隐身/锁定）',
          accelerator: 'CmdOrCtrl+L',
          click: () => handleBossKey(),
        },
        {
          label: '打开源管理',
          accelerator: 'CmdOrCtrl+Shift+M',
          click: () => {
            const win = targetWindow();
            if (win) win.webContents.send('ui:open-sources');
          },
        },
      ],
    });

    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  /* ------------------------- IPC 辅助 ------------------------- */

  function jsonReadyHandler(channel, fn) {
    ipcMain.handle(channel, async (event, ...args) => {
      gate.assert(channel);
      return fn(event, ...args);
    });
  }

  function showOpen(options) {
    const win = targetWindow();
    return win
      ? dialog.showOpenDialog(win, options)
      : dialog.showOpenDialog(options);
  }

  function showSave(options) {
    const win = targetWindow();
    return win
      ? dialog.showSaveDialog(win, options)
      : dialog.showSaveDialog(options);
  }

  function parsePackInput(input, label) {
    if (typeof input === 'string') {
      const text = input.trim();
      if (!text) throw new Error(`${label} 内容为空`);
      try {
        return JSON.parse(text);
      } catch (err) {
        throw new Error(`${label} JSON 解析失败：${err.message}`);
      }
    }
    if (input == null) throw new Error(`${label} 缺少内容`);
    return input;
  }

  function findSource(sourceOrId) {
    if (sourceOrId && typeof sourceOrId === 'object' && !Array.isArray(sourceOrId)) {
      return sourceOrId;
    }
    const id = String(sourceOrId == null ? '' : sourceOrId);
    if (!id) throw new Error('缺少数据源 id');
    const found = storage.getSources().find((source) => String(source.id) === id);
    if (!found) throw new Error(`未找到数据源：${id}`);
    return found;
  }

  /**
   * 归一化镜像配置为 origin 列表：非法项忽略、去重。
   * @param {any} raw
   * @returns {string[]}
   */
  function normalizeMirrorOrigins(raw) {
    const origins = [];
    for (const entry of Array.isArray(raw) ? raw : [raw]) {
      const text = String(entry == null ? '' : entry).trim();
      if (!text) continue;
      try {
        const origin = new URL(text).origin;
        if (origin && !origins.includes(origin)) origins.push(origin);
      } catch (_err) {
        // 非法地址直接忽略。
      }
    }
    return origins;
  }

  /**
   * 自动发现新镜像后的持久化：合并去重后写回源配置，并通知窗口刷新。
   * @param {string} sourceId
   * @param {string[]} newMirrors
   */
  function handleDiscoveredMirrors(sourceId, newMirrors) {
    const id = String(sourceId == null ? '' : sourceId);
    if (!id) return;
    const incoming = normalizeMirrorOrigins(newMirrors);
    if (!incoming.length) return;

    const found = storage
      .getSources()
      .find((source) => String(source && source.id) === id);
    if (!found) return;

    const existing = normalizeMirrorOrigins([
      ...(Array.isArray(found.mirrors) ? found.mirrors : []),
      ...(Array.isArray(found.fallbackUrls) ? found.fallbackUrls : []),
    ]);
    const added = incoming.filter((origin) => !existing.includes(origin));
    if (!added.length) return;

    const updated = Object.assign({}, found, {
      mirrors: [...existing, ...added],
    });

    try {
      storage.importSourcePack([updated]);
      if (!gate.isLocked()) {
        broadcastSourcesUpdated({ sourceId: id, mirrors: added });
      }
    } catch (err) {
      console.warn(`[mirror] 新镜像保存失败：${err.message}`);
    }
  }

  /* ------------------------- IPC 注册 ------------------------- */

  function registerIpc() {
    // 状态查询：锁定状态下仍可访问，便于渲染层展示锁屏。
    jsonReadyHandler('app:status', () => {
      const settings = storage.getSettings();
      return {
        version: app.getVersion(),
        locked: gate.isLocked(),
        hasPin: settings.hasPin,
        blurCovers: settings.blurCovers,
        proxyMode: settings.proxyMode,
        subscriptionUrl: settings.subscriptionUrl,
        autoFetchDetails: settings.autoFetchDetails,
        cleanMode: Boolean(settings.cleanMode),
        dataDir: storage.dataDir,
      };
    });

    /* ------------------------- sources ------------------------- */

    jsonReadyHandler('sources:list', () => storage.getSources());

    jsonReadyHandler('sources:import', (_event, input) => {
      const pack = parsePackInput(input, '导入内容');
      return storage.importSourcePack(pack);
    });

    jsonReadyHandler('sources:importFile', async () => {
      const result = await showOpen({
        title: '导入源包',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (!result || result.canceled || !result.filePaths || !result.filePaths.length) {
        return { canceled: true };
      }

      const filePath = result.filePaths[0];
      const text = fs.readFileSync(filePath, 'utf8');
      let pack;
      try {
        pack = JSON.parse(text);
      } catch (err) {
        throw new Error(`源包 JSON 解析失败：${err.message}`);
      }

      return Object.assign({ canceled: false, filePath }, storage.importSourcePack(pack));
    });

    jsonReadyHandler('sources:importUrl', async (_event, rawUrl) => {
      const target = validateHttpUrl(rawUrl);
      const res = await fetchText(target, { timeoutMs: 12000 });
      if (!res.ok) {
        throw new Error(`拉取源包失败：HTTP ${res.status}`);
      }
      let pack;
      try {
        pack = JSON.parse(res.text);
      } catch (err) {
        throw new Error(`源包 JSON 解析失败：${err.message}`);
      }
      return storage.importSourcePack(pack);
    });

    jsonReadyHandler('sources:syncSubscription', (_event, url) =>
      syncSubscriptionPack(storage, url)
    );

    jsonReadyHandler('sources:export', (_event, name) =>
      storage.exportSourcePack(name)
    );

    jsonReadyHandler('sources:exportFile', async (_event, name) => {
      const pack = storage.exportSourcePack(name);
      const result = await showSave({
        title: '导出源包',
        defaultPath: 'magnetbox-sources.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (!result || result.canceled || !result.filePath) {
        return { canceled: true };
      }

      fs.writeFileSync(
        result.filePath,
        `${JSON.stringify(pack, null, 2)}\n`,
        'utf8'
      );
      return { canceled: false, filePath: result.filePath };
    });

    jsonReadyHandler('sources:toggle', (_event, payload) => {
      const data = payload && typeof payload === 'object' ? payload : {};
      if (data.id == null || data.id === '') throw new Error('sources:toggle 缺少 id');
      return storage.toggleSource(data.id, data.enabled);
    });

    jsonReadyHandler('sources:delete', (_event, id) => {
      if (id == null || id === '') throw new Error('sources:delete 缺少 id');
      return storage.deleteSource(id);
    });

    jsonReadyHandler('sources:test', (_event, payload) => {
      const data = payload && typeof payload === 'object' ? payload : {};
      const source = findSource(data.sourceOrId);
      return runner.testSource(source, data.sampleQuery);
    });

    /* ------------------------- search / detail ------------------------- */

    jsonReadyHandler('search:run', async (_event, payload) => {
      const data = payload && typeof payload === 'object' ? payload : {};
      const query = typeof data.query === 'string' ? data.query : '';
      const rawOpts = data.opts && typeof data.opts === 'object' ? data.opts : {};
      const opts = Object.assign({}, rawOpts);
      // 首次搜索默认连拉 3 页；点“加载更多”可传 { page: 4, maxPages: 3 }。
      opts.maxPages =
        Number.isFinite(opts.maxPages) && opts.maxPages > 0 ? opts.maxPages : 3;
      opts.onDiscoveredMirrors = handleDiscoveredMirrors;

      const result = await runner.searchSources(storage.getSources(), query, opts);

      if (query.trim()) {
        try {
          storage.addHistory({
            type: 'search',
            query,
            count: Array.isArray(result.items) ? result.items.length : 0,
          });
        } catch (_err) {
          // 历史写入失败不应影响检索结果返回。
        }
      }

      return result;
    });

    jsonReadyHandler('detail:fetch', (_event, payload) => {
      const data = payload && typeof payload === 'object' ? payload : {};
      const item = data.item && typeof data.item === 'object' ? data.item : {};
      const sourceId = data.sourceId || item.sourceId;
      const source = findSource(sourceId);
      const opts = Object.assign(
        {},
        data.opts && typeof data.opts === 'object' ? data.opts : {},
        { onDiscoveredMirrors: handleDiscoveredMirrors }
      );
      return runner.fetchItemDetail(source, item, opts);
    });

    /* ------------------------- discover ------------------------- */

    jsonReadyHandler('discover:list', () =>
      runner.listDiscoverFeeds(storage.getSources())
    );

    jsonReadyHandler('discover:fetch', (_event, payload) => {
      const data = payload && typeof payload === 'object' ? payload : {};
      return runner.fetchDiscover(
        storage.getSources(),
        {
          sourceId: data.sourceId,
          feedId: data.feedId,
          page: data.page,
          maxPages: data.maxPages,
        },
        { onDiscoveredMirrors: handleDiscoveredMirrors }
      );
    });

    /* ------------------------- clipboard / shell ------------------------- */

    jsonReadyHandler('clipboard:copy', (_event, text) => {
      clipboard.writeText(String(text == null ? '' : text));
      return { ok: true };
    });

    jsonReadyHandler('shell:open', async (_event, url) => {
      const target = validateExternalUrl(url);
      await shell.openExternal(target);
      return { ok: true, url: target };
    });

    /* ------------------------- favorites ------------------------- */

    jsonReadyHandler('favorites:list', () => storage.getFavorites());
    jsonReadyHandler('favorites:add', (_event, item) => storage.addFavorite(item));
    jsonReadyHandler('favorites:remove', (_event, id) => storage.removeFavorite(id));

    /* ------------------------- history ------------------------- */

    jsonReadyHandler('history:list', (_event, limit) => storage.getHistory(limit));
    jsonReadyHandler('history:add', (_event, entry) => storage.addHistory(entry));
    jsonReadyHandler('history:clear', () => storage.clearHistory());

    /* ------------------------- settings ------------------------- */

    jsonReadyHandler('settings:get', () => storage.getSettings());

    jsonReadyHandler('settings:update', async (_event, patch) => {
      const current = storage.getSettings();
      const candidate = Object.assign({}, current, patch && typeof patch === 'object' ? patch : {});
      if (candidate.proxyMode === 'custom') {
        buildProxyConfig(candidate);
      }
      const next = storage.updateSettings(patch);
      await applyProxySettings(session.defaultSession, next);
      return next;
    });

    /* ------------------------- auth ------------------------- */

    jsonReadyHandler('auth:setPin', (_event, payload) => {
      const data = payload && typeof payload === 'object' ? payload : {};
      const pin = data.pin == null ? '' : String(data.pin);
      const result = storage.setPin(pin);
      // 清除 PIN 后保持解锁状态。
      if (pin === '' && gate.isLocked()) {
        gate.setLocked(false);
        broadcastLockChanged(false);
      }
      return result;
    });

    jsonReadyHandler('auth:unlock', (_event, pin) => {
      const ok = storage.verifyPin(pin);
      if (ok) {
        gate.setLocked(false);
        broadcastLockChanged(false);
        return { ok: true, locked: false };
      }
      return { ok: false, locked: gate.isLocked() };
    });

    jsonReadyHandler('auth:lock', () => {
      if (storage.getSettings().hasPin) {
        gate.setLocked(true);
        broadcastLockChanged(true);
      }
      return { ok: true, locked: gate.isLocked() };
    });
  }

  /* ------------------------- 生命周期 ------------------------- */

  app.whenReady().then(async () => {
    const dataDir = process.env.MAGNETBOX_DATA_DIR || app.getPath('userData');
    storage = createStorage(dataDir);

    let settings = storage.getSettings();
    gate = createPinGate({ locked: Boolean(settings.hasPin) });

    await applyProxySettings(session.defaultSession, settings);

    // 数据源为空时，尝试导入随包预置源（失败仅告警，不阻塞启动）。
    try {
      loadPresetIfEmpty(
        storage,
        resolvePresetPaths({
          envPath: process.env.MAGNETBOX_PRESET_FILE,
          exePath: process.execPath,
          resourcesPath: process.resourcesPath,
        })
      );
    } catch (err) {
      console.warn(`[preset] 预置源处理失败：${err.message}`);
    }

    settings = storage.getSettings();

    registerIpc();
    buildMenu();

    mainWindow = createWindow();

    // 后台静默同步一次订阅源包，完成后通知窗口刷新。
    if (settings.subscriptionUrl) {
      syncSubscriptionPack(storage)
        .then((result) => {
          if (!gate.isLocked()) broadcastSourcesUpdated(result);
        })
        .catch((err) => {
          console.warn(`[subscription] 订阅同步失败：${err.message}`);
        });
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // 阻止 webview 附加（纵深防御）。
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
}

if (hasElectron) {
  bootstrapElectron();
}

module.exports = {
  validateExternalUrl,
  buildProxyConfig,
  applyProxySettings,
  createPinGate,
  resolvePresetPaths,
  loadPresetIfEmpty,
  syncSubscriptionPack,
  ALLOWED_EXTERNAL_PROTOCOLS,
  LOCK_EXEMPT_CHANNELS,
  LOCKED_ERROR_MESSAGE,
};
