'use strict';

/**
 * MagnetBox 预加载脚本（CommonJS）
 *
 * 在沙箱化（sandbox: true）且 contextIsolation 开启的渲染进程中运行，
 * 仅通过 contextBridge 暴露一组最小化、显式白名单的 IPC 方法。
 * 绝不向页面暴露 ipcRenderer、require、fs、process 等原始对象。
 */

const { contextBridge, ipcRenderer } = require('electron');

function invoke(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args);
}

/**
 * 订阅主进程事件，只向回调透传 payload，不泄露 IPC event 对象。
 * @param {string} channel
 * @param {(payload:any)=>void} callback
 * @returns {() => void} 取消订阅函数
 */
function subscribe(channel, callback) {
  if (typeof callback !== 'function') {
    return () => {};
  }
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api = {
  // 应用状态
  getAppStatus: () => invoke('app:status'),

  // 数据源管理
  sourcesList: () => invoke('sources:list'),
  sourcesImport: (input) => invoke('sources:import', input),
  sourcesImportFile: () => invoke('sources:importFile'),
  sourcesImportUrl: (url) => invoke('sources:importUrl', url),
  sourcesSyncSubscription: (url) => invoke('sources:syncSubscription', url),
  sourcesExport: (name) => invoke('sources:export', name),
  sourcesExportFile: (name) => invoke('sources:exportFile', name),
  sourcesToggle: (id, enabled) => invoke('sources:toggle', { id, enabled }),
  sourcesDelete: (id) => invoke('sources:delete', id),
  sourcesTest: (payload) => invoke('sources:test', payload),

  // 检索与详情
  searchRun: (payload) => invoke('search:run', payload),
  detailFetch: (payload) => invoke('detail:fetch', payload),

  // 推荐 / 发现榜单
  discoverList: () => invoke('discover:list'),
  discoverFetch: (payload) => invoke('discover:fetch', payload),

  // 剪贴板 / 外部链接
  clipboardCopy: (text) => invoke('clipboard:copy', text),
  shellOpen: (url) => invoke('shell:open', url),

  // 收藏
  favoritesList: () => invoke('favorites:list'),
  favoritesAdd: (item) => invoke('favorites:add', item),
  favoritesRemove: (id) => invoke('favorites:remove', id),

  // 历史
  historyList: (limit) => invoke('history:list', limit),
  historyAdd: (entry) => invoke('history:add', entry),
  historyClear: () => invoke('history:clear'),

  // 设置
  settingsGet: () => invoke('settings:get'),
  settingsUpdate: (patch) => invoke('settings:update', patch),

  // 锁屏 / PIN
  authSetPin: (pin) => invoke('auth:setPin', { pin }),
  authUnlock: (pin) => invoke('auth:unlock', pin),
  authLock: () => invoke('auth:lock'),

  // 事件订阅（返回取消订阅函数）
  onFocusSearch: (cb) => subscribe('ui:focus-search', cb),
  onBossKey: (cb) => subscribe('ui:boss-key', cb),
  onOpenSources: (cb) => subscribe('ui:open-sources', cb),
  onLockChanged: (cb) => subscribe('auth:lock-changed', cb),
  onSourcesUpdated: (cb) => subscribe('sources:updated', cb),
};

contextBridge.exposeInMainWorld('magnetBox', api);
