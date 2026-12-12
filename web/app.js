'use strict';

/**
 * MagnetBox 渲染层（web/app.js）
 *
 * 设计约束：
 *  - 只通过 preload 暴露的 window.magnetBox 与主进程通信，不接触 Node / IPC 原始对象。
 *  - 所有节点一律用 document.createElement + textContent + setAttribute 构造，
 *    绝不拼接 HTML 字符串，也不使用任何会解析 HTML 的赋值方式。
 *  - 封面图 / 播放直链在写入 src 之前统一走 http(s) 协议白名单校验。
 */

(() => {
  const MODAL_IDS = [
    'modal-sources',
    'modal-favorites',
    'modal-settings',
    'modal-detail',
    'modal-lightbox',
  ];
  const FILTERS = ['all', 'magnet'];
  const MAX_TAGS = 10;
  const TOAST_LIFE_MS = 2600;

  const state = {
    version: '',
    locked: false,
    hasPin: false,
    blurCovers: false,
    proxyMode: 'system',
    proxyUrl: '',
    subscriptionUrl: '',
    autoFetchDetails: true,
    sources: [],
    favorites: [],
    favoritesMap: new Map(),
    history: [],
    results: [],
    query: '',
    filter: 'all',
    activeTab: 'favorites',
    busy: false,
    searchSeq: 0,
    pageSize: 3,
    nextPage: 1,
    hasMore: false,
    loadingMore: false,
    expanded: new Set(),
    detailBusy: new Set(),
    detailLoading: new Set(),
    detailKey: '',
    detailItem: null,
    lightbox: { urls: [], index: -1 },
    modalStack: [],
    mode: 'search',
    discoverFeeds: [],
    activeDiscover: null,
    discoverSeq: 0,
    cleanMode: false,
  };

  const dom = {};

  /* ------------------------------------------------------------------ */
  /* 基础工具                                                             */
  /* ------------------------------------------------------------------ */

  function cacheDom() {
    dom.btnLockNow = document.getElementById('btn-lock-now');
    dom.btnBlurToggle = document.getElementById('btn-blur-toggle');
    dom.btnOpenFavorites = document.getElementById('btn-open-favorites');
    dom.btnOpenSources = document.getElementById('btn-open-sources');
    dom.btnOpenSettings = document.getElementById('btn-open-settings');
    dom.brandMark = document.querySelector('.app-header .brand-mark');

    dom.searchForm = document.getElementById('search-form');
    dom.searchInput = document.getElementById('search-input');
    dom.btnClearSearch = document.getElementById('btn-clear-search');
    dom.btnSearchSubmit = document.getElementById('btn-search-submit');
    dom.filterPills = document.getElementById('filter-pills');
    dom.sourceReports = document.getElementById('source-reports');
    dom.discoverBar = document.getElementById('discover-bar');

    dom.emptyState = document.getElementById('empty-state');
    dom.resultsList = document.getElementById('results-list');
    dom.loadMoreWrap = document.getElementById('load-more-wrap');
    dom.btnLoadMore = document.getElementById('btn-load-more');
    dom.btnEmptyOpenSources = document.getElementById('btn-empty-open-sources');

    dom.modalSources = document.getElementById('modal-sources');
    dom.subscriptionUrlInput = document.getElementById('subscription-url-input');
    dom.btnSyncSubscription = document.getElementById('btn-sync-subscription');
    dom.importFileInput = document.getElementById('import-file-input');
    dom.btnImportFile = document.getElementById('btn-import-file');
    dom.importUrlInput = document.getElementById('import-url-input');
    dom.btnImportUrl = document.getElementById('btn-import-url');
    dom.importJsonInput = document.getElementById('import-json-input');
    dom.btnImportJson = document.getElementById('btn-import-json');
    dom.btnExportSources = document.getElementById('btn-export-sources');
    dom.testQueryInput = document.getElementById('test-query-input');
    dom.sourcesList = document.getElementById('sources-list');

    dom.modalFavorites = document.getElementById('modal-favorites');
    dom.favoritesList = document.getElementById('favorites-list');
    dom.historyList = document.getElementById('history-list');
    dom.btnClearHistory = document.getElementById('btn-clear-history');
    dom.tabFavoritesPanel = document.getElementById('tab-favorites-panel');
    dom.tabHistoryPanel = document.getElementById('tab-history-panel');

    dom.modalSettings = document.getElementById('modal-settings');
    dom.settingProxyMode = document.getElementById('setting-proxy-mode');
    dom.settingProxyUrlWrap = document.getElementById('setting-proxy-url-wrap');
    dom.settingProxyUrl = document.getElementById('setting-proxy-url');
    dom.settingBlurCovers = document.getElementById('setting-blur-covers');
    dom.settingAutoFetchDetails = document.getElementById('setting-auto-fetch-details');
    dom.btnSaveSettings = document.getElementById('btn-save-settings');
    dom.pinStatusText = document.getElementById('pin-status-text');
    dom.settingPinInput = document.getElementById('setting-pin-input');
    dom.btnSetPin = document.getElementById('btn-set-pin');
    dom.btnClearPin = document.getElementById('btn-clear-pin');


    dom.modalDetail = document.getElementById('modal-detail');
    dom.detailTitle = document.getElementById('detail-title');
    dom.detailMetaWrap = document.getElementById('detail-meta-wrap');
    dom.detailMagnetsList = document.getElementById('detail-magnets-list');
    dom.detailMagnetHint = document.getElementById('detail-magnet-hint');
    dom.detailGallerySection = document.getElementById('detail-gallery-section');
    dom.detailGallery = document.getElementById('detail-gallery');
    dom.detailGalleryHint = document.getElementById('detail-gallery-hint');

    dom.modalLightbox = document.getElementById('modal-lightbox');
    dom.lightboxImg = document.getElementById('lightbox-img');
    dom.lightboxCaption = document.getElementById('lightbox-caption');
    dom.btnLightboxPrev = document.getElementById('btn-lightbox-prev');
    dom.btnLightboxNext = document.getElementById('btn-lightbox-next');

    dom.lockOverlay = document.getElementById('lock-overlay');
    dom.lockForm = document.getElementById('lock-form');
    dom.lockPinInput = document.getElementById('lock-pin-input');
    dom.btnUnlock = document.getElementById('btn-unlock');
    dom.lockError = document.getElementById('lock-error');

    dom.toastContainer = document.getElementById('toast-container');

    dom.filterButtons = Array.from(document.querySelectorAll('#filter-pills .pill'));
    dom.tabButtons = Array.from(document.querySelectorAll('.tab[data-tab]'));
    dom.emptyTitle = dom.emptyState.querySelector('.empty-title');
    dom.emptyText = dom.emptyState.querySelector('.empty-text');
  }

  /**
   * 创建节点：className / text / attrs / children。
   * @param {string} tag
   * @param {{className?:string, text?:string|number, attrs?:object, children?:Array<Node|null>}} [options]
   * @returns {HTMLElement}
   */
  function el(tag, options) {
    const node = document.createElement(tag);
    const opts = options || {};

    if (opts.className) node.setAttribute('class', opts.className);
    if (opts.text !== undefined && opts.text !== null) {
      node.textContent = String(opts.text);
    }
    if (opts.attrs) {
      for (const key of Object.keys(opts.attrs)) {
        const value = opts.attrs[key];
        if (value === undefined || value === null || value === false) continue;
        node.setAttribute(key, String(value));
      }
    }
    if (opts.children) {
      for (const child of opts.children) {
        if (child) node.appendChild(child);
      }
    }
    return node;
  }

  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function truncate(value, max) {
    const text = String(value === null || value === undefined ? '' : value);
    if (text.length <= max) return text;
    return `${text.slice(0, Math.max(0, max - 1))}…`;
  }

  /**
   * 仅接受绝对 http / https 地址，其余一律返回空串。
   * @param {unknown} value
   * @returns {string}
   */
  function safeHttpUrl(value) {
    if (typeof value !== 'string') return '';
    const text = value.trim();
    if (!text) return '';
    try {
      const parsed = new URL(text);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      if (!parsed.hostname) return '';
      return parsed.href;
    } catch (_err) {
      return '';
    }
  }

  function isMagnetUri(value) {
    return typeof value === 'string' && /^magnet:\?/i.test(value.trim());
  }

  function errorText(err) {
    const raw = err && err.message ? err.message : String(err || '未知错误');
    return raw
      .replace(/^Error invoking remote method '[^']+':\s*/i, '')
      .replace(/^Error:\s*/i, '')
      .trim();
  }

  function toast(message, type) {
    if (!dom.toastContainer) return;
    const text = String(message === null || message === undefined ? '' : message);
    if (!text) return;

    const kind = type === 'success' || type === 'error' || type === 'warn' ? type : 'info';
    const node = el('div', { className: `toast toast-${kind}`, text });
    dom.toastContainer.appendChild(node);

    while (dom.toastContainer.children.length > 4) {
      dom.toastContainer.removeChild(dom.toastContainer.firstChild);
    }

    window.setTimeout(() => {
      node.classList.add('is-leaving');
      window.setTimeout(() => {
        if (node.parentNode === dom.toastContainer) dom.toastContainer.removeChild(node);
      }, 240);
    }, TOAST_LIFE_MS);
  }

  function formatTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    try {
      return date.toLocaleString('zh-CN', { hour12: false });
    } catch (_err) {
      return date.toISOString();
    }
  }


  /* ------------------------------------------------------------------ */
  /* IPC 调用                                                             */
  /* ------------------------------------------------------------------ */

  async function api(name, ...args) {
    const bridge = window.magnetBox;
    if (!bridge || typeof bridge[name] !== 'function') {
      throw new Error(`当前运行环境缺少接口：${name}`);
    }
    try {
      return await bridge[name](...args);
    } catch (err) {
      const message = errorText(err);
      if (message.includes('已锁定')) showLock();
      const wrapped = new Error(message);
      wrapped.cause = err;
      throw wrapped;
    }
  }

  async function openExternal(url) {
    const safe = safeHttpUrl(url);
    if (!safe) {
      toast('外链不是合法的 http/https 地址', 'error');
      return;
    }
    try {
      await api('shellOpen', safe);
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  async function openMagnet(uri) {
    if (!isMagnetUri(uri)) {
      toast('磁力链接格式不正确', 'error');
      return;
    }
    try {
      await api('shellOpen', uri.trim());
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  async function copyMagnet(item, uri) {
    if (!isMagnetUri(uri)) {
      toast('磁力链接格式不正确', 'error');
      return;
    }
    try {
      await api('clipboardCopy', uri.trim());
      toast('磁力已复制', 'success');
      try {
        await api('historyAdd', {
          type: 'copy',
          title: item && item.title ? item.title : '',
          query: state.query,
        });
        refreshHistory();
      } catch (_err) {
        /* 历史写入失败不影响复制结果 */
      }
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* 启动                                                                 */
  /* ------------------------------------------------------------------ */

  async function start() {
    cacheDom();
    bindEvents();
    bindBridgeEvents();
    bindBrandEgg();
    switchTab(state.activeTab);
    applyBlurUi();
    updateLockButton();

    try {
      const status = await api('getAppStatus');
      applyStatus(status);
    } catch (err) {
      toast(errorText(err), 'error');
      return;
    }

    if (state.locked) {
      showLock();
      return;
    }

    await loadInitialData();
  }

  function syncSubscriptionUi() {
    if (dom.subscriptionUrlInput) dom.subscriptionUrlInput.value = state.subscriptionUrl;
    if (dom.settingAutoFetchDetails) {
      dom.settingAutoFetchDetails.checked = state.autoFetchDetails;
    }
  }

  function applyStatus(status) {
    const data = status && typeof status === 'object' ? status : {};
    state.locked = Boolean(data.locked);
    state.hasPin = Boolean(data.hasPin);
    state.blurCovers = Boolean(data.blurCovers);
    state.proxyMode = typeof data.proxyMode === 'string' ? data.proxyMode : 'system';
    if (typeof data.subscriptionUrl === 'string') state.subscriptionUrl = data.subscriptionUrl;
    if (typeof data.autoFetchDetails === 'boolean') state.autoFetchDetails = data.autoFetchDetails;
    if (typeof data.version === 'string') state.version = data.version;
    if (typeof data.cleanMode === 'boolean') state.cleanMode = data.cleanMode;
    syncSubscriptionUi();
    updateLockButton();
    applyBlurUi();
    applyCleanModeUi();
    if (state.results.length) renderResults();
  }

  function bindBridgeEvents() {
    const bridge = window.magnetBox;
    if (!bridge) return;

    if (typeof bridge.onLockChanged === 'function') {
      bridge.onLockChanged((payload) => {
        const locked = Boolean(payload && payload.locked);
        if (locked) showLock();
        else hideLockAndReload();
      });
    }

    if (typeof bridge.onFocusSearch === 'function') {
      bridge.onFocusSearch(() => {
        if (state.locked) return;
        closeAllModals();
        dom.searchInput.focus();
        dom.searchInput.select();
      });
    }

    if (typeof bridge.onBossKey === 'function') {
      bridge.onBossKey(() => {
        if (state.hasPin) return;
        state.blurCovers = !state.blurCovers;
        applyBlurUi();
        toast(state.blurCovers ? '隐身模糊已开启' : '隐身模糊已关闭');
      });
    }

    if (typeof bridge.onSourcesUpdated === 'function') {
      bridge.onSourcesUpdated((payload) => {
        const data = payload && typeof payload === 'object' ? payload : {};
        if (typeof data.subscriptionUrl === 'string') {
          state.subscriptionUrl = data.subscriptionUrl;
        }
        syncSubscriptionUi();

        const ready = async () => {
          try {
            await refreshSources();
          } catch (_err) {
            /* 后台刷新失败不影响当前视图 */
          }
          refreshDiscoverFeeds();
          if (!state.results.length) renderResults();
        };
        ready();
      });
    }

    // 维护者快捷键：即使买家模式隐藏了「源管理」按钮，也能直接打开
    if (typeof bridge.onOpenSources === 'function') {
      bridge.onOpenSources(() => {
        if (state.locked) {
          showLock();
          return;
        }
        openSourcesModal();
      });
    }
  }

  /**
   * 顶栏 Logo 连击彩蛋：5 次快速点击打开源管理（无快捷键时的调试入口）。
   */
  function bindBrandEgg() {
    if (!dom.brandMark) return;
    let count = 0;
    let lastAt = 0;
    const WINDOW_MS = 1600;

    dom.brandMark.addEventListener('click', () => {
      const now = Date.now();
      count = now - lastAt <= WINDOW_MS ? count + 1 : 1;
      lastAt = now;
      if (count < 5) return;
      count = 0;
      if (state.locked) {
        showLock();
        return;
      }
      openSourcesModal();
    });
  }

  async function loadInitialData() {
    const settled = await Promise.allSettled([
      api('sourcesList'),
      api('favoritesList'),
      api('historyList', 100),
      api('settingsGet'),
    ]);

    let failed = false;

    const [sourcesRes, favoritesRes, historyRes, settingsRes] = settled;

    if (sourcesRes.status === 'fulfilled') {
      state.sources = Array.isArray(sourcesRes.value) ? sourcesRes.value : [];
    } else {
      state.sources = [];
      failed = true;
    }

    if (favoritesRes.status === 'fulfilled') {
      state.favorites = Array.isArray(favoritesRes.value) ? favoritesRes.value : [];
      state.favoritesMap = new Map(
        state.favorites
          .filter((entry) => entry && entry.id)
          .map((entry) => [String(entry.id), entry])
      );
    } else {
      failed = true;
    }

    if (historyRes.status === 'fulfilled') {
      state.history = Array.isArray(historyRes.value) ? historyRes.value : [];
    } else {
      failed = true;
    }

    if (settingsRes.status === 'fulfilled') {
      applySettingsToForm(settingsRes.value || {});
    } else {
      failed = true;
    }

    renderSources();
    renderFavorites();
    renderHistory();
    refreshDiscoverFeeds();
    applyBlurUi();
    updateLockButton();
    renderResults();

    if (failed) toast('部分本地数据加载失败，可稍后重试', 'warn');
  }

  /* ------------------------------------------------------------------ */
  /* 锁屏                                                                 */
  /* ------------------------------------------------------------------ */

  function updateLockButton() {
    if (!dom.btnLockNow) return;
    dom.btnLockNow.hidden = !state.hasPin;
  }

  /**
   * 买家模式：隐藏一切「源管理」入口，让界面只剩检索本身。
   * 维护者仍可通过快捷键或 Logo 连击打开源管理。
   */
  function applyCleanModeUi() {
    const clean = state.cleanMode === true;
    if (dom.btnOpenSources) dom.btnOpenSources.hidden = clean;
    if (dom.btnEmptyOpenSources) dom.btnEmptyOpenSources.hidden = clean;
  }

  function showLock() {
    state.locked = true;
    closeAllModals();
    if (dom.btnUnlock) dom.btnUnlock.disabled = false;
    if (!dom.lockOverlay.hidden) {
      dom.lockPinInput.focus();
      return;
    }
    dom.lockError.textContent = '';
    dom.lockPinInput.value = '';
    dom.lockOverlay.hidden = false;
    window.setTimeout(() => {
      try {
        dom.lockPinInput.focus();
      } catch (_err) {
        /* 焦点失败不影响锁屏 */
      }
    }, 30);
  }

  async function hideLockAndReload() {
    if (!state.locked && dom.lockOverlay.hidden) return;
    state.locked = false;
    dom.lockOverlay.hidden = true;
    dom.lockError.textContent = '';
    dom.lockPinInput.value = '';
    await loadInitialData();
  }

  async function handleUnlockSubmit(event) {
    event.preventDefault();
    const pin = dom.lockPinInput.value.trim();

    if (!pin) {
      dom.lockError.textContent = '请输入 PIN';
      dom.lockPinInput.focus();
      return;
    }

    dom.btnUnlock.disabled = true;
    dom.lockError.textContent = '';

    try {
      const result = await api('authUnlock', pin);
      if (result && result.ok) {
        await hideLockAndReload();
        toast('已解锁', 'success');
      } else {
        dom.lockError.textContent = 'PIN 不正确';
        dom.lockPinInput.value = '';
        dom.lockPinInput.focus();
      }
    } catch (err) {
      dom.lockError.textContent = errorText(err);
    } finally {
      dom.btnUnlock.disabled = false;
    }
  }

  async function handleLockNow() {
    closeAllModals();
    try {
      const result = await api('authLock');
      if (result && result.locked) showLock();
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* 隐身模糊                                                             */
  /* ------------------------------------------------------------------ */

  function applyBlurUi() {
    if (dom.btnBlurToggle) {
      dom.btnBlurToggle.setAttribute('aria-pressed', state.blurCovers ? 'true' : 'false');
      dom.btnBlurToggle.setAttribute(
        'class',
        state.blurCovers ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm'
      );
      dom.btnBlurToggle.textContent = state.blurCovers ? '隐身模糊 · 开' : '隐身模糊';
    }
    const covers = document.querySelectorAll('.result-cover');
    for (const cover of covers) {
      cover.classList.toggle('is-blurred', state.blurCovers);
    }
    const detailMedia = document.querySelectorAll('.detail-cover, .detail-thumb');
    for (const node of detailMedia) {
      node.classList.toggle('is-blurred', state.blurCovers);
    }
  }

  function toggleBlur() {
    state.blurCovers = !state.blurCovers;
    applyBlurUi();
  }

  /* ------------------------------------------------------------------ */
  /* 检索                                                                 */
  /* ------------------------------------------------------------------ */

  function syncClearButton() {
    dom.btnClearSearch.hidden = dom.searchInput.value.length === 0;
  }

  function setSearchBusy(busy) {
    state.busy = Boolean(busy);
    dom.btnSearchSubmit.disabled = state.busy;
    dom.btnSearchSubmit.textContent = state.busy ? '检索中…' : '检索';
  }

  function hasEmptyQuerySource() {
    return state.sources.some(
      (source) =>
        source &&
        source.enabled !== false &&
        (source.type === 'rss' || source.type === 'tme_web')
    );
  }

  /**
   * 是否存在可翻页的启用 web_rule 源（searchUrl 带 {page} 占位符）。
   * @returns {boolean}
   */
  function hasPagedWebRuleSource() {
    return state.sources.some(
      (source) =>
        source &&
        source.enabled !== false &&
        source.type === 'web_rule' &&
        String(source.searchUrl || '').includes('{page}')
    );
  }

  /**
   * 同步「加载更多」按钮的禁用态与文案。
   */
  function updateLoadMoreButton() {
    if (!dom.btnLoadMore) return;
    const idleLabel = state.mode === 'discover' ? '加载更多推荐' : '加载更多结果';
    dom.btnLoadMore.disabled = state.loadingMore === true;
    dom.btnLoadMore.textContent = state.loadingMore ? '加载中…' : idleLabel;
  }

  async function runSearch(rawQuery) {
    if (state.locked) {
      showLock();
      return;
    }

    const query = String(rawQuery === null || rawQuery === undefined ? '' : rawQuery).trim();

    if (!query && !hasEmptyQuerySource()) {
      toast('请输入关键词，或先添加支持空关键词的 RSS / 频道源', 'warn');
      dom.searchInput.focus();
      return;
    }

    const seq = (state.searchSeq += 1);

    if (state.mode === 'discover' || state.activeDiscover) {
      state.mode = 'search';
      state.activeDiscover = null;
      renderDiscoverBar();
    }

    state.query = query;
    state.detailBusy.clear();
    state.loadingMore = false;
    state.hasMore = false;
    setSearchBusy(true);
    updateLoadMoreButton();
    renderSearching();

    try {
      const result = await api('searchRun', {
        query,
        opts: { page: 1, maxPages: state.pageSize },
      });
      if (seq !== state.searchSeq) return;

      state.results = Array.isArray(result && result.items) ? result.items : [];
      state.nextPage = 1 + state.pageSize;
      state.hasMore =
        hasPagedWebRuleSource() &&
        !(result && result.hasMore === false) &&
        state.results.length > 0;
      renderSourceReports(
        result && Array.isArray(result.sourceReports) ? result.sourceReports : [],
        state.results.length
      );
      renderResults();
      updateLoadMoreButton();
      kickAutoDetailFetch(seq);

      if (query) refreshHistory();
    } catch (err) {
      if (seq !== state.searchSeq) return;
      state.results = [];
      state.nextPage = 1;
      state.hasMore = false;
      clearNode(dom.sourceReports);
      renderResults();
      updateLoadMoreButton();
      toast(errorText(err), 'error');
    } finally {
      if (seq === state.searchSeq) setSearchBusy(false);
    }
  }

  function renderSearching() {
    clearNode(dom.sourceReports);
    const enabled = state.sources.filter((source) => source && source.enabled !== false).length;
    dom.sourceReports.appendChild(
      el('div', {
        className: 'source-report',
        children: [
          el('span', { className: 'chip-warn', text: '检索中' }),
          el('span', {
            className: 'source-report-name',
            text: enabled ? `正在并行检索 ${enabled} 个源` : '没有启用的数据源',
          }),
          el('span', { className: 'source-report-msg', text: '请稍候' }),
        ],
      })
    );
  }

  function renderSourceReports(reports, resultCount) {
    clearNode(dom.sourceReports);
    const list = Array.isArray(reports) ? reports : [];

    if (!list.length) {
      dom.sourceReports.appendChild(
        el('div', {
          className: 'source-report',
          children: [
            el('span', { className: 'chip-warn', text: '无源' }),
            el('span', { className: 'source-report-name', text: '没有启用的数据源' }),
            el('span', { className: 'source-report-msg', text: '先在源管理里导入或启用一个源' }),
          ],
        })
      );
      return;
    }

    let total = 0;
    let duration = 0;
    const failures = [];

    for (const report of list) {
      const item = report && typeof report === 'object' ? report : {};
      const count = Number(item.count);
      const cost = Number(item.durationMs);
      if (Number.isFinite(count)) total += count;
      if (Number.isFinite(cost)) duration = Math.max(duration, cost);
      if (item.ok !== true) failures.push(item);
    }

    const shown = Number.isFinite(resultCount) ? resultCount : total;
    const summaryParts = [`共 ${shown} 条结果`];
    if (duration > 0) summaryParts.push(`${duration} ms`);

    dom.sourceReports.appendChild(
      el('div', {
        className: 'source-report source-report-summary',
        children: [
          el('span', {
            className: failures.length ? 'chip-warn' : 'chip-ok',
            text: '已检索',
          }),
          el('span', { className: 'source-report-name', text: summaryParts.join(' · ') }),
          failures.length
            ? el('span', {
                className: 'source-report-msg',
                text: `${failures.length} 个源失败`,
              })
            : null,
        ],
      })
    );

    for (const failure of failures) {
      const name = String(failure.name || failure.id || '未知源');
      dom.sourceReports.appendChild(
        el('div', {
          className: 'source-report',
          children: [
            el('span', { className: 'chip-error', text: '失败' }),
            el('span', { className: 'source-report-name', text: name }),
            el('span', {
              className: 'source-report-msg',
              text: truncate(failure.error || '未知错误', 120),
            }),
          ],
        })
      );
    }
  }

  /* ------------------------------------------------------------------ */
  /* 推荐榜单                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * 把各种可能形态的 discoverList 返回值整理成统一结构。
   * @param {unknown} payload
   * @returns {Array<{sourceId:string, feedId:string, label:string}>}
   */
  function normalizeDiscoverFeeds(payload) {
    const raw = Array.isArray(payload)
      ? payload
      : payload && Array.isArray(payload.feeds)
        ? payload.feeds
        : payload && Array.isArray(payload.items)
          ? payload.items
          : [];

    const out = [];
    const seen = new Set();

    const push = (entry, fallbackSourceId) => {
      if (!entry || typeof entry !== 'object') return;
      const feedId = String(entry.id || entry.feedId || entry.key || '').trim();
      const sourceId = String(entry.sourceId || fallbackSourceId || '').trim();
      if (!feedId || !sourceId) return;
      const print = `${sourceId}::${feedId}`;
      if (seen.has(print)) return;
      seen.add(print);
      const label = String(entry.name || entry.label || entry.title || feedId).trim();
      out.push({ sourceId, feedId, label: truncate(label || feedId, 24) });
    };

    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const nested = Array.isArray(entry.feeds)
        ? entry.feeds
        : Array.isArray(entry.items)
          ? entry.items
          : null;
      if (nested) {
        const sourceId = String(entry.sourceId || entry.source || entry.id || '').trim();
        for (const sub of nested) push(sub, sourceId);
      } else {
        push(entry, entry.sourceId);
      }
    }

    return out;
  }

  function isActiveDiscover(feed) {
    const active = state.activeDiscover;
    if (!active || !feed) return false;
    return active.sourceId === feed.sourceId && active.feedId === feed.feedId;
  }

  function renderDiscoverBar() {
    if (!dom.discoverBar) return;
    clearNode(dom.discoverBar);

    if (!state.discoverFeeds.length) {
      dom.discoverBar.hidden = true;
      return;
    }

    dom.discoverBar.hidden = false;
    for (const feed of state.discoverFeeds) {
      const active = isActiveDiscover(feed);
      const button = el('button', {
        className: `pill pill-discover${active ? ' is-active' : ''}`,
        text: feed.label,
        attrs: {
          type: 'button',
          title: feed.label,
          'aria-pressed': active ? 'true' : 'false',
        },
      });
      button.addEventListener('click', () => loadDiscoverFeed(feed));
      dom.discoverBar.appendChild(button);
    }
  }

  async function refreshDiscoverFeeds() {
    const bridge = window.magnetBox;
    const seq = (state.discoverSeq += 1);

    const resetToSearch = () => {
      if (state.mode !== 'discover') return;
      state.mode = 'search';
      state.activeDiscover = null;
    };

    if (!bridge || typeof bridge.discoverList !== 'function') {
      state.discoverFeeds = [];
      resetToSearch();
      renderDiscoverBar();
      return;
    }

    try {
      const payload = await bridge.discoverList();
      if (seq !== state.discoverSeq) return;
      state.discoverFeeds = normalizeDiscoverFeeds(payload);
    } catch (_err) {
      if (seq !== state.discoverSeq) return;
      state.discoverFeeds = [];
    }

    const active = state.activeDiscover;
    if (active && !state.discoverFeeds.some((feed) => isActiveDiscover(feed))) {
      state.activeDiscover = null;
      if (state.mode === 'discover') state.mode = 'search';
    }

    renderDiscoverBar();
  }

  function normalizeDiscoverItems(result, sourceId) {
    const raw = result && Array.isArray(result.items)
      ? result.items
      : Array.isArray(result)
        ? result
        : [];
    const items = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      items.push(
        entry.sourceId ? entry : Object.assign({}, entry, { sourceId })
      );
    }
    return items;
  }

  function renderDiscovering(label) {
    clearNode(dom.sourceReports);
    dom.sourceReports.appendChild(
      el('div', {
        className: 'source-report',
        children: [
          el('span', { className: 'chip-warn', text: '加载中' }),
          el('span', {
            className: 'source-report-name',
            text: `正在加载「${truncate(label || '推荐榜单', 20)}」`,
          }),
          el('span', { className: 'source-report-msg', text: '请稍候' }),
        ],
      })
    );
  }

  function renderDiscoverReports(result, count) {
    const reports = result && Array.isArray(result.sourceReports) ? result.sourceReports : [];
    if (reports.length) {
      renderSourceReports(reports, count);
      return;
    }

    clearNode(dom.sourceReports);
    const duration = Number(result && result.durationMs);
    dom.sourceReports.appendChild(
      el('div', {
        className: 'source-report source-report-summary',
        children: [
          el('span', { className: 'chip-ok', text: '推荐' }),
          el('span', { className: 'source-report-name', text: `共 ${count} 条` }),
          Number.isFinite(duration)
            ? el('span', { className: 'source-report-msg', text: `${duration} ms` })
            : null,
        ],
      })
    );
  }

  async function loadDiscoverFeed(feed) {
    if (!feed || !feed.feedId) return;
    if (state.locked) {
      showLock();
      return;
    }

    const bridge = window.magnetBox;
    if (!bridge || typeof bridge.discoverFetch !== 'function') {
      toast('当前版本暂不支持推荐榜单', 'warn');
      return;
    }

    const seq = (state.searchSeq += 1);

    state.mode = 'discover';
    state.activeDiscover = { sourceId: feed.sourceId, feedId: feed.feedId };
    state.query = '';
    state.results = [];
    state.detailBusy.clear();
    state.nextPage = 1;
    state.hasMore = false;
    state.loadingMore = false;
    setSearchBusy(true);
    updateLoadMoreButton();
    renderDiscoverBar();
    renderDiscovering(feed.label);

    clearNode(dom.resultsList);
    if (dom.loadMoreWrap) dom.loadMoreWrap.hidden = true;
    if (dom.emptyState) dom.emptyState.hidden = true;

    try {
      const result = await api('discoverFetch', {
        sourceId: feed.sourceId,
        feedId: feed.feedId,
        page: 1,
        maxPages: 1,
      });
      if (seq !== state.searchSeq) return;

      state.results = normalizeDiscoverItems(result, feed.sourceId);
      state.nextPage = 2;
      state.hasMore = (!result || result.hasMore !== false) && state.results.length > 0;

      renderDiscoverReports(result, state.results.length);
      renderResults();
      updateLoadMoreButton();
      kickAutoDetailFetch(seq);
    } catch (err) {
      if (seq !== state.searchSeq) return;
      state.results = [];
      state.hasMore = false;
      clearNode(dom.sourceReports);
      renderResults();
      updateLoadMoreButton();
      toast(errorText(err), 'error');
    } finally {
      if (seq === state.searchSeq) setSearchBusy(false);
    }
  }

  async function loadMoreDiscover() {
    const active = state.activeDiscover;
    if (!active || state.locked) {
      if (state.locked) showLock();
      return;
    }
    if (state.loadingMore || !state.hasMore) return;

    const bridge = window.magnetBox;
    if (!bridge || typeof bridge.discoverFetch !== 'function') return;

    const seq = state.searchSeq;
    state.loadingMore = true;
    updateLoadMoreButton();

    try {
      const result = await api('discoverFetch', {
        sourceId: active.sourceId,
        feedId: active.feedId,
        page: state.nextPage,
        maxPages: 1,
      });
      if (seq !== state.searchSeq) return;

      const incoming = normalizeDiscoverItems(result, active.sourceId);
      const seen = new Set();
      for (const item of state.results) {
        for (const print of itemFingerprints(item)) seen.add(print);
      }

      const added = [];
      for (const item of incoming) {
        const prints = itemFingerprints(item);
        if (!prints.length || prints.some((print) => seen.has(print))) continue;
        for (const print of prints) seen.add(print);
        added.push(item);
      }

      if (!added.length) {
        state.hasMore = false;
        renderResults();
        toast('没有更多推荐了');
        return;
      }

      state.results = state.results.concat(added);
      state.nextPage += 1;
      if (result && result.hasMore === false) state.hasMore = false;

      renderResults();
      kickAutoDetailFetch(seq, added);
    } catch (err) {
      if (seq !== state.searchSeq) return;
      toast(errorText(err), 'error');
    } finally {
      if (seq === state.searchSeq) {
        state.loadingMore = false;
        updateLoadMoreButton();
      }
    }
  }


  /* ------------------------------------------------------------------ */
  /* 结果渲染                                                             */
  /* ------------------------------------------------------------------ */

  function itemKey(item) {
    if (!item || typeof item !== 'object') return '';
    if (item.id) return String(item.id);
    return [item.sourceId, item.title, item.detailUrl, item.msgUrl]
      .map((value) => String(value === null || value === undefined ? '' : value))
      .join('|');
  }

  function magnetList(item) {
    if (!item || !Array.isArray(item.magnets)) return [];
    return item.magnets.filter((magnet) => magnet && isMagnetUri(magnet.uri));
  }

  function hasMagnet(item) {
    return magnetList(item).length > 0;
  }

  function matchesFilter(item) {
    if (state.filter === 'magnet') return hasMagnet(item);
    return true;
  }

  function updateEmptyState(kind) {
    const titles = {
      idle: '还没有结果',
      'no-sources': '还没有数据源',
      'no-results': '没有找到结果',
      'no-discover': '榜单暂时没有内容',
      'no-match': '当前筛选下没有结果',
    };

    let text = '';
    const clean = state.cleanMode === true;
    if (kind === 'idle') {
      const enabledCount = state.sources.filter(
        (source) => source && source.enabled !== false
      ).length;
      if (enabledCount > 0) {
        text = `已就绪 · ${enabledCount} 个数据源，直接输入人名、番号或关键词回车检索`;
      } else {
        text = state.sources.length
          ? '输入关键词开始检索，所有查询都在本机完成。'
          : clean
            ? '输入人名、番号或关键词，回车即可检索。'
            : '先添加一个源，再从搜索框输入关键词开始检索。所有查询都在本地完成。';
      }
    } else if (kind === 'no-sources') {
      text = clean
        ? '输入人名、番号或关键词，回车即可检索。'
        : '先添加一个源，再从搜索框输入关键词开始检索。所有查询都在本地完成。';
    } else if (kind === 'no-discover') {
      text = clean
        ? '换个榜单试试，或者稍后再看。'
        : '换个榜单试试，或到源管理里检查该榜单对应的源是否可用。';
    } else if (kind === 'no-results') {
      text = state.query
        ? `没有找到「${state.query}」相关内容，试试更短或更常见的关键词。`
        : '当前源没有返回结果，换个关键词或检查源状态。';
    } else {
      text = '切换到「全部」可以查看其余结果。';
    }

    dom.emptyTitle.textContent =
      clean && kind === 'no-sources' ? titles.idle : titles[kind] || titles.idle;
    dom.emptyText.textContent = text;
    dom.emptyState.hidden = false;
  }

  function renderResults() {
    clearNode(dom.resultsList);

    for (const button of dom.filterButtons) {
      const active = button.getAttribute('data-filter') === state.filter;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }

    if (dom.loadMoreWrap) dom.loadMoreWrap.hidden = true;

    if (!state.results.length) {
      if (state.mode === 'discover') updateEmptyState('no-discover');
      else if (!state.sources.length && !state.query) updateEmptyState('no-sources');
      else updateEmptyState(state.query ? 'no-results' : 'idle');
      return;
    }

    const filtered = state.results.filter(matchesFilter);

    if (!filtered.length) {
      updateEmptyState('no-match');
      return;
    }

    dom.emptyState.hidden = true;
    for (const item of filtered) {
      dom.resultsList.appendChild(buildResultCard(item));
    }

    if (dom.loadMoreWrap) {
      dom.loadMoreWrap.hidden = !(state.hasMore && filtered.length > 0);
    }
  }

  function makeBadge(className, text) {
    return el('span', { className, text });
  }

  function actionButton(label, className, handler, disabled) {
    const button = el('button', {
      className,
      text: label,
      attrs: { type: 'button' },
    });
    if (disabled) button.disabled = true;
    button.addEventListener('click', handler);
    return button;
  }

  function collectTags(item) {
    const tags = [];
    for (const magnet of magnetList(item)) {
      if (!Array.isArray(magnet.tags)) continue;
      for (const tag of magnet.tags) {
        const text = String(tag || '').trim();
        if (text && !tags.includes(text)) tags.push(text);
      }
    }
    return tags.slice(0, MAX_TAGS);
  }

  /**
   * 规整演员名单：只接受字符串、去空白、去重。
   * @param {object} item
   * @returns {string[]}
   */
  function actorNames(item) {
    if (!item || !Array.isArray(item.actors)) return [];
    const names = [];
    for (const raw of item.actors) {
      const text = String(raw === null || raw === undefined ? '' : raw).trim();
      if (text && !names.includes(text)) names.push(text);
    }
    return names;
  }

  /**
   * 以演员名为关键词重新检索，并收起所有弹窗。
   * @param {string} name
   */
  function searchActor(name) {
    const query = String(name === null || name === undefined ? '' : name).trim();
    if (!query) return;
    closeAllModals();
    if (dom.searchInput) {
      dom.searchInput.value = query;
      syncClearButton();
    }
    runSearch(query);
  }

  function buildActorBadge(name) {
    const button = el('button', {
      className: 'badge badge-actor',
      text: name,
      attrs: {
        type: 'button',
        title: `检索「${name}」的全部作品`,
        'aria-label': `检索演员 ${name} 的作品`,
      },
    });
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      searchActor(name);
    });
    return button;
  }

  function buildCover(item) {
    const code = Array.isArray(item.codes) && item.codes.length
      ? String(item.codes[0])
      : 'MAGNET';

    const cover = el('div', {
      className: `result-cover${state.blurCovers ? ' is-blurred' : ''}`,
    });

    const fallback = el('div', { className: 'cover-fallback', text: code });
    cover.appendChild(fallback);

    const coverUrl = safeHttpUrl(item.cover);
    if (coverUrl) {
      const img = el('img');
      img.addEventListener('load', () => {
        fallback.hidden = true;
        // 竖版封面改 contain，完整展示整张图，避免只露出半张脸
        if (img.naturalHeight > img.naturalWidth) cover.classList.add('is-portrait');
        else cover.classList.remove('is-portrait');
      });
      img.addEventListener('error', () => {
        img.hidden = true;
        fallback.hidden = false;
      });
      img.setAttribute('alt', '');
      img.setAttribute('loading', 'lazy');
      img.setAttribute('decoding', 'async');
      img.setAttribute('referrerpolicy', 'no-referrer');
      img.setAttribute('src', coverUrl);
      cover.appendChild(img);
    }

    const badges = el('div', { className: 'result-cover-badges' });
    if (Array.isArray(item.codes)) {
      for (const rawCode of item.codes.slice(0, 3)) {
        const text = String(rawCode || '').trim();
        if (text) badges.appendChild(makeBadge('badge badge-code', text));
      }
    }
    if (badges.firstChild) cover.appendChild(badges);

    if (item.duration) {
      cover.appendChild(
        el('span', {
          className: 'result-cover-duration',
          text: String(item.duration),
        })
      );
    }

    if (canOpenDetail(item)) {
      cover.classList.add('is-clickable');
      cover.setAttribute('role', 'button');
      cover.setAttribute('tabindex', '0');
      cover.setAttribute('aria-label', '查看详情与剧照');
      cover.addEventListener('click', () => openDetailModal(item));
      cover.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openDetailModal(item);
        }
      });
    }

    return cover;
  }

  function buildMagnetRow(item, magnet, index) {
    const row = el('div', { className: 'source-item' });
    const main = el('div', { className: 'source-item-main' });

    const labelText = magnet.name || magnet.dn || `磁力 ${index + 1}`;
    const name = el('div', {
      className: 'source-item-name',
      text: labelText,
    });

    const tagText = Array.isArray(magnet.tags) && magnet.tags.length
      ? magnet.tags.join(' / ')
      : '';
    const infoText = [magnet.size, tagText].filter(Boolean).join(' · ');
    const info = el('div', {
      className: 'source-item-url',
      text: infoText || truncate(magnet.uri, 64),
    });

    main.appendChild(name);
    main.appendChild(info);

    const actions = el('div', { className: 'source-item-actions' });
    actions.appendChild(
      actionButton('复制', 'btn btn-ghost btn-sm', () => copyMagnet(item, magnet.uri))
    );
    actions.appendChild(
      actionButton('下载器', 'btn btn-ghost btn-sm', () => openMagnet(magnet.uri))
    );

    row.appendChild(main);
    row.appendChild(actions);
    return row;
  }

  function buildDetailButton(item, key) {
    const busy = state.detailBusy.has(key);
    return actionButton(
      busy ? '获取中…' : '获取磁力',
      'btn btn-primary btn-sm',
      () => handleDetailFetch(item, key),
      busy
    );
  }

  function buildFavoriteButton(item) {
    const id = String(item.id);
    const active = state.favoritesMap.has(id);
    return actionButton(
      active ? '已收藏' : '收藏',
      active ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm',
      () => toggleFavorite(item)
    );
  }

  function buildResultCard(item) {
    const card = el('article', { className: 'result-card' });
    const key = itemKey(item);

    card.appendChild(buildCover(item));

    const body = el('div', { className: 'result-body' });

    const title = el('h3', { className: 'result-title', text: item.title || '(无标题)' });
    if (canOpenDetail(item)) {
      title.classList.add('is-clickable');
      title.setAttribute('role', 'button');
      title.setAttribute('tabindex', '0');
      title.setAttribute('aria-label', '查看详情与剧照');
      title.addEventListener('click', () => openDetailModal(item));
      title.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openDetailModal(item);
        }
      });
    }
    body.appendChild(title);

    const actors = actorNames(item);
    if (actors.length) {
      const actorRow = el('div', { className: 'result-actors' });
      actorRow.appendChild(el('span', { className: 'result-actors-label', text: '主演：' }));
      for (const name of actors.slice(0, 4)) actorRow.appendChild(buildActorBadge(name));
      body.appendChild(actorRow);
    }

    const meta = el('div', { className: 'result-meta' });
    if (item.size) meta.appendChild(el('span', { text: String(item.size) }));
    if (item.date) meta.appendChild(el('span', { text: String(item.date) }));
    if (item.meta) meta.appendChild(el('span', { text: truncate(item.meta, 90) }));
    if (meta.firstChild) body.appendChild(meta);

    const tags = collectTags(item);
    if (tags.length) {
      const tagRow = el('div', { className: 'result-tags' });
      for (const tag of tags) tagRow.appendChild(makeBadge('badge badge-tag', tag));
      body.appendChild(tagRow);
    }

    const magnets = magnetList(item);
    const detailUrl = safeHttpUrl(item.detailUrl);
    const msgUrl = safeHttpUrl(item.msgUrl);

    const actions = el('div', { className: 'result-actions' });

    if (magnets.length) {
      actions.appendChild(
        actionButton('复制磁力', 'btn btn-primary btn-sm', () =>
          copyMagnet(item, magnets[0].uri)
        )
      );
      actions.appendChild(
        actionButton('下载器', 'btn btn-ghost btn-sm', () => openMagnet(magnets[0].uri))
      );
      if (magnets.length > 1) {
        const expanded = state.expanded.has(key);
        actions.appendChild(
          actionButton(
            expanded ? `收起 (${magnets.length})` : `展开 (${magnets.length})`,
            'btn btn-ghost btn-sm',
            () => {
              if (state.expanded.has(key)) state.expanded.delete(key);
              else state.expanded.add(key);
              renderResults();
            }
          )
        );
      }
    }

    const needsDetail =
      item.needsDetail === true ||
      (item.sourceType === 'web_rule' && magnets.length === 0 && detailUrl !== '');

    if (needsDetail) {
      actions.appendChild(buildDetailButton(item, key));
    }

    if (canOpenDetail(item)) {
      actions.appendChild(
        actionButton('剧照 / 详情', 'btn btn-ghost btn-sm', () => openDetailModal(item))
      );
    }

    if (Array.isArray(item.externalLinks)) {
      for (const link of item.externalLinks) {
        const url = safeHttpUrl(link && link.url);
        if (!url) continue;
        const label = truncate((link && link.label) || '外链', 12);
        actions.appendChild(
          actionButton(`打开 ${label}`, 'btn btn-ghost btn-sm', () => openExternal(url))
        );
      }
    }

    if (!state.cleanMode && (detailUrl || msgUrl)) {
      actions.appendChild(
        actionButton('原页', 'btn btn-ghost btn-sm', () =>
          openExternal(detailUrl || msgUrl)
        )
      );
    }

    if (item.id) actions.appendChild(buildFavoriteButton(item));

    body.appendChild(actions);

    if (magnets.length > 1 && state.expanded.has(key)) {
      const list = el('div', { className: 'sources-list' });
      magnets.forEach((magnet, index) => {
        list.appendChild(buildMagnetRow(item, magnet, index));
      });
      body.appendChild(list);
    }

    card.appendChild(body);
    return card;
  }

  async function handleDetailFetch(item, key) {
    if (state.detailBusy.has(key)) return;
    state.detailBusy.add(key);
    renderResults();

    try {
      const next = await api('detailFetch', { sourceId: item.sourceId, item });
      const index = state.results.findIndex((entry) => itemKey(entry) === key);
      if (index >= 0 && next && typeof next === 'object') {
        state.results[index] = next;
      }
      state.expanded.add(key);

      if (next && magnetList(next).length) toast('已获取磁力', 'success');
      else {
        toast(
          state.cleanMode
            ? '没有解析到磁力，可以稍后再试'
            : '没有解析到磁力，可点「原页」手动查看',
          'warn'
        );
      }
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      state.detailBusy.delete(key);
      renderResults();
    }
  }

  /**
   * 自动补全候选：web_rule 源、尚无磁力、详情地址为合法 http(s) 的条目，最多 8 条。
   * @param {Array<object>} [items] 指定候选集合，缺省为当前全部结果
   * @returns {Array<object>}
   */
  function autoDetailTargets(items) {
    const list = Array.isArray(items) ? items : state.results;
    return list
      .filter(
        (item) =>
          item &&
          (item.sourceType === 'web_rule' || item.needsDetail === true || state.mode === 'discover') &&
          !magnetList(item).length &&
          safeHttpUrl(item.detailUrl) !== ''
      )
      .slice(0, 8);
  }

  /**
   * 搜索完成后在后台补全前 8 条详情磁力（并发上限 3）。
   * 新检索会立刻中止旧批次的写入；单条失败静默，保留手动「获取磁力」按钮。
   * @param {number} seq
   * @param {Array<object>} [specificItems] 指定要补全的条目（用于「加载更多」的增量结果）
   */
  function kickAutoDetailFetch(seq, specificItems) {
    if (!state.autoFetchDetails) return;

    const targets = autoDetailTargets(specificItems);
    if (!targets.length) return;

    const keys = [];
    for (const item of targets) {
      const key = itemKey(item);
      if (!key || state.detailBusy.has(key)) continue;
      state.detailBusy.add(key);
      keys.push(key);
    }
    if (!keys.length) return;
    renderResults();

    const queue = targets.slice();
    const concurrency = Math.min(3, queue.length);

    const worker = async () => {
      while (queue.length) {
        if (seq !== state.searchSeq) return;
        const item = queue.shift();
        const key = itemKey(item);

        let next = null;
        try {
          next = await api('detailFetch', { sourceId: item.sourceId, item });
        } catch (_err) {
          next = null;
        }

        if (seq !== state.searchSeq) return;

        if (next && typeof next === 'object') {
          const index = state.results.findIndex((entry) => itemKey(entry) === key);
          if (index >= 0) state.results[index] = next;
        }
        state.detailBusy.delete(key);
        renderResults();
      }
    };

    Promise.all(Array.from({ length: concurrency }, () => worker())).catch(() => {
      /* 后台补全异常不影响检索结果 */
    });
  }

  const MAGNET_HASH_RE = /urn:btih:([a-z0-9]+)/i;

  /**
   * 条目去重指纹：条目键、详情地址、磁力 hash（无 hash 时退回整条 uri）。
   * @param {object} item
   * @returns {string[]}
   */
  function itemFingerprints(item) {
    const prints = [];
    if (!item || typeof item !== 'object') return prints;

    const key = itemKey(item);
    if (key) prints.push(`item:${key}`);

    const detailUrl = String(item.detailUrl || '').trim();
    if (detailUrl) prints.push(`detail:${detailUrl}`);

    if (Array.isArray(item.magnets)) {
      for (const magnet of item.magnets) {
        const uri = magnet && magnet.uri ? String(magnet.uri).trim() : '';
        if (!uri) continue;
        const hashMatch = uri.match(MAGNET_HASH_RE);
        if (hashMatch) prints.push(`hash:${hashMatch[1].toLowerCase()}`);
        else prints.push(`uri:${uri.toLowerCase()}`);
      }
    }

    return prints;
  }

  /**
   * 加载下一页结果：按 pageSize 递增翻页，去重后追加，并对新增条目补全磁力。
   */
  async function loadMoreResults() {
    if (state.mode === 'discover') {
      await loadMoreDiscover();
      return;
    }
    if (state.loadingMore || !state.hasMore || state.locked) return;

    const seq = state.searchSeq;
    state.loadingMore = true;
    updateLoadMoreButton();

    try {
      const result = await api('searchRun', {
        query: state.query,
        opts: { page: state.nextPage, maxPages: state.pageSize },
      });
      if (seq !== state.searchSeq) return;

      const incoming = Array.isArray(result && result.items) ? result.items : [];
      const seen = new Set();
      for (const item of state.results) {
        for (const print of itemFingerprints(item)) seen.add(print);
      }

      const added = [];
      for (const item of incoming) {
        if (!item || typeof item !== 'object') continue;
        const prints = itemFingerprints(item);
        if (!prints.length) continue;
        if (prints.some((print) => seen.has(print))) continue;
        for (const print of prints) seen.add(print);
        added.push(item);
      }

      if (!added.length) {
        state.hasMore = false;
        renderResults();
        toast('没有更多结果了');
        return;
      }

      state.results = state.results.concat(added);
      state.nextPage += state.pageSize;
      if (result && result.hasMore === false) state.hasMore = false;

      renderResults();
      kickAutoDetailFetch(seq, added);
    } catch (err) {
      if (seq !== state.searchSeq) return;
      toast(errorText(err), 'error');
    } finally {
      if (seq === state.searchSeq) {
        state.loadingMore = false;
        updateLoadMoreButton();
      }
    }
  }

  async function toggleFavorite(item) {
    const id = item && item.id ? String(item.id) : '';
    if (!id) {
      toast('该条目缺少 id，无法收藏', 'warn');
      return;
    }

    try {
      if (state.favoritesMap.has(id)) {
        await api('favoritesRemove', id);
        state.favoritesMap.delete(id);
        state.favorites = state.favorites.filter(
          (entry) => !entry || String(entry.id) !== id
        );
        toast('已取消收藏');
      } else {
        const saved = await api('favoritesAdd', item);
        const entry = saved && typeof saved === 'object' ? saved : item;
        state.favoritesMap.set(id, entry);
        state.favorites = [
          entry,
          ...state.favorites.filter((existing) => !existing || String(existing.id) !== id),
        ];
        toast('已收藏', 'success');
      }

      renderResults();
      renderFavorites();
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* 弹窗                                                                 */
  /* ------------------------------------------------------------------ */

  function openModal(id, options) {
    const opts = options || {};
    if (!opts.keepOthers) {
      for (const other of MODAL_IDS) {
        if (other !== id) closeModal(other);
      }
    }
    const modal = document.getElementById(id);
    if (!modal) return;
    modal.hidden = false;
    state.modalStack = state.modalStack.filter((entry) => entry !== id);
    state.modalStack.push(id);
  }

  function closeModal(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    if (id === 'modal-detail') {
      resetDetailModal();
      closeModal('modal-lightbox');
    }
    if (id === 'modal-lightbox') releaseLightbox();
    modal.hidden = true;
    state.modalStack = state.modalStack.filter((entry) => entry !== id);
  }

  function closeAllModals() {
    for (const id of MODAL_IDS.slice()) closeModal(id);
  }

  function isModalOpen(id) {
    const modal = document.getElementById(id);
    return Boolean(modal && !modal.hidden);
  }

  /* ------------------------------------------------------------------ */
  /* 详情与剧照                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * 条目剧照地址：兼容字符串与 { url | src | image } 对象，全部走 http(s) 白名单。
   * @param {object} item
   * @returns {string[]}
   */
  function previewUrls(item) {
    if (!item || !Array.isArray(item.previews)) return [];
    const urls = [];
    for (const entry of item.previews) {
      const raw =
        typeof entry === 'string'
          ? entry
          : entry && (entry.url || entry.src || entry.image);
      const safe = safeHttpUrl(raw);
      if (safe && !urls.includes(safe)) urls.push(safe);
    }
    return urls;
  }

  /**
   * 是否值得打开详情弹窗：有可打开的详情页、已有磁力或剧照。
   * @param {object} item
   * @returns {boolean}
   */
  function canOpenDetail(item) {
    if (!item || typeof item !== 'object') return false;
    if (safeHttpUrl(item.detailUrl)) return true;
    if (magnetList(item).length) return true;
    return previewUrls(item).length > 0;
  }

  function currentDetailItem() {
    const key = state.detailKey;
    if (!key) return state.detailItem;
    const index = state.results.findIndex((entry) => itemKey(entry) === key);
    if (index >= 0) return state.results[index];
    return state.detailItem;
  }

  function renderDetailMeta(item) {
    if (!dom.detailMetaWrap) return;
    clearNode(dom.detailMetaWrap);

    const data = item && typeof item === 'object' ? item : {};
    const code = Array.isArray(data.codes) && data.codes.length
      ? String(data.codes[0])
      : 'MAGNET';

    const cover = el('div', {
      className: `detail-cover${state.blurCovers ? ' is-blurred' : ''}`,
    });
    const fallback = el('div', { className: 'cover-fallback', text: code });
    cover.appendChild(fallback);

    const coverUrl = safeHttpUrl(data.cover);
    if (coverUrl) {
      const img = el('img');
      img.setAttribute('alt', '');
      img.setAttribute('loading', 'lazy');
      img.setAttribute('decoding', 'async');
      img.setAttribute('referrerpolicy', 'no-referrer');
      img.addEventListener('load', () => {
        fallback.hidden = true;
        // 竖版海报给详情封面更高的画框，整图完整露出
        if (img.naturalHeight > img.naturalWidth) cover.classList.add('is-portrait');
        else cover.classList.remove('is-portrait');
      });
      img.addEventListener('error', () => {
        img.hidden = true;
        fallback.hidden = false;
      });
      img.setAttribute('src', coverUrl);
      cover.appendChild(img);
    }

    const info = el('div', { className: 'detail-info' });

    const badges = el('div', { className: 'detail-badges' });
    if (Array.isArray(data.codes)) {
      for (const rawCode of data.codes.slice(0, 4)) {
        const text = String(rawCode || '').trim();
        if (text) badges.appendChild(makeBadge('badge badge-code', text));
      }
    }
    if (data.duration) badges.appendChild(makeBadge('badge', String(data.duration)));
    if (badges.firstChild) info.appendChild(badges);

    const meta = el('div', { className: 'detail-meta' });
    if (data.size) meta.appendChild(el('span', { text: String(data.size) }));
    if (data.date) meta.appendChild(el('span', { text: String(data.date) }));
    if (meta.firstChild) info.appendChild(meta);

    const actors = actorNames(data);
    if (actors.length) {
      const actorRow = el('div', { className: 'detail-actors' });
      actorRow.appendChild(el('span', { className: 'detail-actors-label', text: '主演：' }));
      for (const name of actors) actorRow.appendChild(buildActorBadge(name));
      info.appendChild(actorRow);
    }

    if (data.meta) {
      info.appendChild(el('p', { className: 'detail-desc', text: truncate(data.meta, 320) }));
    }

    const actions = el('div', { className: 'detail-actions' });
    const detailUrl = safeHttpUrl(data.detailUrl);
    const msgUrl = safeHttpUrl(data.msgUrl);

    if (data.id) {
      const id = String(data.id);
      const active = state.favoritesMap.has(id);
      actions.appendChild(
        actionButton(
          active ? '已收藏' : '收藏',
          active ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm',
          async () => {
            await toggleFavorite(item);
            const latest = currentDetailItem() || item;
            state.detailItem = latest;
            renderDetailMeta(latest);
          }
        )
      );
    }

    if (!state.cleanMode && (detailUrl || msgUrl)) {
      actions.appendChild(
        actionButton('原页', 'btn btn-ghost btn-sm', () =>
          openExternal(detailUrl || msgUrl)
        )
      );
    }

    if (actions.firstChild) info.appendChild(actions);

    dom.detailMetaWrap.appendChild(cover);
    dom.detailMetaWrap.appendChild(info);
  }

  function renderDetailMagnets(item, key) {
    if (!dom.detailMagnetsList) return;
    clearNode(dom.detailMagnetsList);
    if (dom.detailMagnetHint) dom.detailMagnetHint.textContent = '';

    if (state.detailLoading.has(key)) {
      dom.detailMagnetsList.appendChild(
        el('div', { className: 'detail-loading', text: '正在获取磁力与剧照…' })
      );
      return;
    }

    const magnets = magnetList(item);
    if (magnets.length) {
      if (dom.detailMagnetHint) {
        dom.detailMagnetHint.textContent = `${magnets.length} 条`;
      }
      magnets.forEach((magnet, index) => {
        dom.detailMagnetsList.appendChild(buildMagnetRow(item, magnet, index));
      });
      return;
    }

    if (safeHttpUrl(item && item.detailUrl)) {
      const row = el('div', {
        className: 'source-item',
        children: [
          el('div', {
            className: 'source-item-main',
            children: [
              el('div', { className: 'source-item-name', text: '尚未解析到磁力' }),
              el('div', {
                className: 'source-item-url',
                text: state.cleanMode
                  ? '可以点「重新获取」再试一次。'
                  : '可以重新获取，或点「原页」手动查看。',
              }),
            ],
          }),
        ],
      });
      const actions = el('div', { className: 'source-item-actions' });
      actions.appendChild(
        actionButton('重新获取', 'btn btn-primary btn-sm', () => {
          const latest = currentDetailItem() || item;
          fetchDetailIntoModal(latest, key);
        })
      );
      row.appendChild(actions);
      dom.detailMagnetsList.appendChild(row);
      return;
    }

    dom.detailMagnetsList.appendChild(
      el('div', { className: 'detail-empty', text: '该条目没有可用磁力' })
    );
  }

  function renderDetailGallery(item, key) {
    if (!dom.detailGallery) return;
    clearNode(dom.detailGallery);
    if (dom.detailGalleryHint) dom.detailGalleryHint.textContent = '';

    const urls = previewUrls(item);

    if (urls.length) {
      if (dom.detailGalleryHint) {
        dom.detailGalleryHint.textContent = `${urls.length} 张 · 点击看大图`;
      }
      urls.forEach((url, index) => {
        const thumb = el('button', {
          className: `detail-thumb${state.blurCovers ? ' is-blurred' : ''}`,
          attrs: { type: 'button', 'aria-label': `查看第 ${index + 1} 张剧照` },
        });
        const img = el('img');
        img.setAttribute('alt', '');
        img.setAttribute('loading', 'lazy');
        img.setAttribute('decoding', 'async');
        img.setAttribute('referrerpolicy', 'no-referrer');
        img.addEventListener('error', () => {
          img.hidden = true;
          thumb.classList.add('is-broken');
        });
        img.setAttribute('src', url);
        thumb.appendChild(img);
        thumb.addEventListener('click', () => openLightbox(urls, index));
        dom.detailGallery.appendChild(thumb);
      });
      return;
    }

    if (state.detailLoading.has(key)) {
      if (dom.detailGalleryHint) dom.detailGalleryHint.textContent = '正在获取剧照…';
      return;
    }

    dom.detailGallery.appendChild(el('div', { className: 'detail-empty', text: '暂无剧照' }));
  }

  function renderDetail(item, key) {
    const data = item && typeof item === 'object' ? item : {};
    if (dom.detailTitle) dom.detailTitle.textContent = data.title || '(无标题)';
    renderDetailMeta(data);
    renderDetailMagnets(data, key);
    renderDetailGallery(data, key);
  }

  /**
   * 打开详情弹窗：先渲染已有信息，再按需后台补全磁力与剧照。
   * @param {object} item
   */
  function openDetailModal(item) {
    if (!item || typeof item !== 'object') return;
    if (state.locked) {
      showLock();
      return;
    }
    if (!canOpenDetail(item)) return;

    const key = itemKey(item);
    state.detailKey = key;
    state.detailItem = item;
    state.detailLoading.delete(key);

    const detailUrl = safeHttpUrl(item.detailUrl);
    const wantsFetch = Boolean(detailUrl) && (!previewUrls(item).length || !magnetList(item).length);

    if (wantsFetch) state.detailLoading.add(key);
    renderDetail(item, key);
    openModal('modal-detail');

    if (wantsFetch) fetchDetailIntoModal(item, key, { force: true });
  }

  /**
   * 强制走详情页解析，回填结果并刷新弹窗内的磁力 / 剧照。
   * @param {object} item
   * @param {string} key
   * @param {{force?:boolean}} [options] force 允许接管已标记为加载中的条目
   */
  async function fetchDetailIntoModal(item, key, options) {
    const opts = options || {};
    const data = item && typeof item === 'object' ? item : null;
    const target = key || (data ? itemKey(data) : '');
    if (!data || !target) return;
    if (state.detailLoading.has(target) && opts.force !== true) return;
    if (!safeHttpUrl(data.detailUrl)) return;

    state.detailLoading.add(target);
    if (state.detailKey === target) {
      renderDetailMagnets(data, target);
      renderDetailGallery(data, target);
    }

    let next = null;
    try {
      next = await api('detailFetch', {
        sourceId: data.sourceId,
        item: data,
        opts: { forceDetail: true },
      });
    } catch (err) {
      if (state.detailKey === target) toast(errorText(err), 'error');
    } finally {
      state.detailLoading.delete(target);
    }

    if (next && typeof next === 'object') {
      const index = state.results.findIndex((entry) => itemKey(entry) === target);
      if (index >= 0) state.results[index] = next;
    }

    if (state.detailKey === target) {
      const stored = state.results.find((entry) => itemKey(entry) === target);
      const latest = next && typeof next === 'object' ? next : stored || data;
      state.detailItem = latest;
      renderDetail(latest, target);
    }

    renderResults();
  }

  function resetDetailModal() {
    if (dom.detailGallery) clearNode(dom.detailGallery);
    if (dom.detailMagnetsList) clearNode(dom.detailMagnetsList);
    if (dom.detailMetaWrap) clearNode(dom.detailMetaWrap);
    if (dom.detailGalleryHint) dom.detailGalleryHint.textContent = '';
    if (dom.detailMagnetHint) dom.detailMagnetHint.textContent = '';
    if (dom.detailTitle) dom.detailTitle.textContent = '详情';
    state.detailKey = '';
    state.detailItem = null;
  }

  function openLightbox(urls, index) {
    const list = Array.isArray(urls) ? urls.map(safeHttpUrl).filter(Boolean) : [];
    if (!list.length) return;

    let start = Number.isInteger(index) ? index : 0;
    start = Math.min(Math.max(start, 0), list.length - 1);

    state.lightbox = { urls: list, index: start };
    openModal('modal-lightbox', { keepOthers: true });
    renderLightbox();
  }

  function renderLightbox() {
    const lightbox = state.lightbox;
    if (!dom.lightboxImg || !lightbox || !lightbox.urls.length) return;

    const index = Math.min(Math.max(lightbox.index, 0), lightbox.urls.length - 1);
    lightbox.index = index;

    dom.lightboxImg.setAttribute('src', lightbox.urls[index]);
    dom.lightboxImg.setAttribute('alt', '');

    if (dom.lightboxCaption) {
      dom.lightboxCaption.textContent = `${index + 1} / ${lightbox.urls.length}`;
    }

    const single = lightbox.urls.length < 2;
    if (dom.btnLightboxPrev) dom.btnLightboxPrev.disabled = single;
    if (dom.btnLightboxNext) dom.btnLightboxNext.disabled = single;
  }

  function stepLightbox(delta) {
    const lightbox = state.lightbox;
    if (!lightbox || lightbox.urls.length < 2) return;
    const total = lightbox.urls.length;
    lightbox.index = (lightbox.index + delta + total) % total;
    renderLightbox();
  }

  function releaseLightbox() {
    if (dom.lightboxImg) {
      dom.lightboxImg.removeAttribute('src');
      dom.lightboxImg.setAttribute('alt', '');
    }
    if (dom.lightboxCaption) dom.lightboxCaption.textContent = '';
    state.lightbox = { urls: [], index: -1 };
  }

  /* ------------------------------------------------------------------ */
  /* 源管理                                                               */
  /* ------------------------------------------------------------------ */

  async function openSourcesModal() {
    if (state.locked) {
      showLock();
      return;
    }
    openModal('modal-sources');
    try {
      await refreshSources();
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  async function refreshSources(render) {
    const list = await api('sourcesList');
    state.sources = Array.isArray(list) ? list : [];
    if (render !== false) renderSources();
    if (!state.results.length) renderResults();
  }

  function sourceSummary(source) {
    const src = source || {};
    if (src.type === 'web_rule') return String(src.searchUrl || '');
    if (src.type === 'tme_web') {
      const channels = Array.isArray(src.channels)
        ? src.channels
            .map((channel) => {
              if (!channel) return '';
              const name = channel.name || channel.channel || '';
              return name ? `@${name}` : '';
            })
            .filter(Boolean)
        : [];
      if (channels.length) return channels.join(' · ');
      return src.channel ? `@${src.channel}` : '';
    }
    return String(src.url || '');
  }

  function renderSources() {
    if (!dom.sourcesList) return;
    clearNode(dom.sourcesList);

    if (!state.sources.length) {
      dom.sourcesList.appendChild(
        el('div', {
          className: 'source-item',
          children: [
            el('div', {
              className: 'source-item-main',
              children: [
                el('div', { className: 'source-item-name', text: '还没有数据源' }),
                el('div', {
                  className: 'source-item-url',
                  text: '从文件、链接或 JSON 导入源包后即可开始检索。',
                }),
              ],
            }),
          ],
        })
      );
      return;
    }

    for (const source of state.sources) {
      dom.sourcesList.appendChild(buildSourceRow(source));
    }
  }

  function buildSourceRow(source) {
    const src = source || {};
    const row = el('div', { className: 'source-item' });
    const main = el('div', { className: 'source-item-main' });

    const nameRow = el('div', { className: 'source-item-name' });
    nameRow.appendChild(el('span', { text: src.name || src.id || '未命名源' }));
    nameRow.appendChild(makeBadge('badge', src.type || 'unknown'));
    if (src.enabled === false) nameRow.appendChild(makeBadge('badge badge-warn', '已停用'));

    const summary = sourceSummary(src);
    const urlRow = el('div', {
      className: 'source-item-url',
      text: summary || `ID：${src.id || '-'}`,
    });

    const metaRow = el('div', {
      className: 'source-item-meta',
      text: `ID：${src.id || '-'} · 类型：${src.type || 'unknown'}`,
    });

    const resultBox = el('div', { className: 'source-item-meta' });

    main.appendChild(nameRow);
    main.appendChild(urlRow);
    main.appendChild(metaRow);
    main.appendChild(resultBox);

    const actions = el('div', { className: 'source-item-actions' });

    const toggleBtn = actionButton(
      src.enabled === false ? '启用' : '停用',
      'btn btn-ghost btn-sm',
      () => handleSourceToggle(src)
    );

    const testBtn = actionButton('测试', 'btn btn-ghost btn-sm', () =>
      handleSourceTest(src, resultBox, testBtn)
    );

    const deleteBtn = actionButton('删除', 'btn btn-danger btn-sm', () =>
      handleSourceDelete(src)
    );

    actions.appendChild(toggleBtn);
    actions.appendChild(testBtn);
    actions.appendChild(deleteBtn);

    row.appendChild(main);
    row.appendChild(actions);
    return row;
  }

  async function handleSourceToggle(source) {
    const enable = source.enabled === false;
    try {
      const updated = await api('sourcesToggle', source.id, enable);
      const index = state.sources.findIndex(
        (entry) => entry && String(entry.id) === String(source.id)
      );
      if (updated && typeof updated === 'object') {
        if (index >= 0) state.sources[index] = updated;
        else state.sources.push(updated);
      } else {
        await refreshSources(false);
      }
      renderSources();
      refreshDiscoverFeeds();
      toast(enable ? '已启用该源' : '已停用该源', 'success');
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  async function handleSourceDelete(source) {
    const name = source.name || source.id || '该数据源';
    if (!window.confirm(`确定删除「${name}」？`)) return;

    try {
      const deleted = await api('sourcesDelete', source.id);
      if (deleted) {
        state.sources = state.sources.filter(
          (entry) => !entry || String(entry.id) !== String(source.id)
        );
        renderSources();
        refreshDiscoverFeeds();
        renderResults();
        toast('已删除数据源', 'success');
      } else {
        toast('未找到该数据源', 'warn');
      }
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  function statusChip(status) {
    const value = String(status || 'error');
    if (value === 'ok') return { className: 'chip-ok', label: '正常' };
    if (value === 'empty') return { className: 'chip-warn', label: '空结果' };
    if (value === 'restricted') return { className: 'chip-warn', label: '受限' };
    if (value === 'not_found') return { className: 'chip-error', label: '不存在' };
    if (value === 'invalid') return { className: 'chip-error', label: '配置无效' };
    return { className: 'chip-error', label: '失败' };
  }

  function renderTestResult(container, result) {
    clearNode(container);
    const data = result && typeof result === 'object' ? result : {};
    const chip = statusChip(data.status);

    const parts = [];
    if (Number.isFinite(Number(data.sampleCount))) parts.push(`${Number(data.sampleCount)} 条`);
    if (Number.isFinite(Number(data.magnetCount))) parts.push(`${Number(data.magnetCount)} 磁力`);
    if (Number.isFinite(Number(data.durationMs))) parts.push(`${Number(data.durationMs)} ms`);
    if (data.message) parts.push(String(data.message));

    container.appendChild(el('span', { className: chip.className, text: chip.label }));
    container.appendChild(el('span', { text: parts.join(' · ') || '无详情' }));
  }

  async function handleSourceTest(source, container, button) {
    if (!button || button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '测试中…';

    clearNode(container);
    container.appendChild(el('span', { className: 'chip-warn', text: '测试中' }));

    const sampleQuery = dom.testQueryInput.value.trim() || 'test';

    try {
      const result = await api('sourcesTest', {
        sourceOrId: source.id,
        sampleQuery,
      });
      renderTestResult(container, result);
    } catch (err) {
      renderTestResult(container, {
        ok: false,
        status: 'error',
        message: errorText(err),
      });
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  async function applyImportResult(result) {
    const data = result && typeof result === 'object' ? result : {};
    const added = Number(data.added);
    const updated = Number(data.updated);

    if (Array.isArray(data.sources)) {
      state.sources = data.sources;
      renderSources();
    } else {
      await refreshSources();
    }

    toast(
      `新增 ${Number.isFinite(added) ? added : 0}，更新 ${Number.isFinite(updated) ? updated : 0}`,
      'success'
    );
    refreshDiscoverFeeds();
    renderResults();
  }

  async function handleImportFile() {
    dom.btnImportFile.disabled = true;
    try {
      const result = await api('sourcesImportFile');
      if (!result || result.canceled) return;
      await applyImportResult(result);
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      dom.btnImportFile.disabled = false;
    }
  }

  async function handleImportUrl() {
    const raw = dom.importUrlInput.value.trim();
    if (!raw) {
      toast('请填写源包地址', 'warn');
      dom.importUrlInput.focus();
      return;
    }

    const safe = safeHttpUrl(raw);
    if (!safe) {
      toast('源包地址必须是 http/https 链接', 'error');
      dom.importUrlInput.focus();
      return;
    }

    dom.btnImportUrl.disabled = true;
    try {
      const result = await api('sourcesImportUrl', safe);
      await applyImportResult(result);
      dom.importUrlInput.value = '';
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      dom.btnImportUrl.disabled = false;
    }
  }

  async function handleImportJson() {
    const text = dom.importJsonInput.value.trim();
    if (!text) {
      toast('请先粘贴源包 JSON', 'warn');
      dom.importJsonInput.focus();
      return;
    }

    dom.btnImportJson.disabled = true;
    try {
      const result = await api('sourcesImport', text);
      await applyImportResult(result);
      dom.importJsonInput.value = '';
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      dom.btnImportJson.disabled = false;
    }
  }

  async function handleSyncSubscription() {
    const raw = dom.subscriptionUrlInput.value.trim();
    const saved = typeof state.subscriptionUrl === 'string' ? state.subscriptionUrl : '';
    const target = raw || saved;

    if (!target) {
      toast('请先填写订阅地址', 'warn');
      dom.subscriptionUrlInput.focus();
      return;
    }

    const safe = safeHttpUrl(target);
    if (!safe) {
      toast('订阅地址必须是 http/https 链接', 'error');
      dom.subscriptionUrlInput.focus();
      return;
    }

    const bridge = window.magnetBox;
    if (!bridge || typeof bridge.sourcesSyncSubscription !== 'function') {
      toast('当前版本暂不支持订阅同步，可先用「从链接导入」拉取源包', 'warn');
      return;
    }

    dom.btnSyncSubscription.disabled = true;
    try {
      const result = await api('sourcesSyncSubscription', safe);
      const data = result && typeof result === 'object' ? result : {};
      const added = Number(data.added);
      const updated = Number(data.updated);

      if (Array.isArray(data.sources)) {
        state.sources = data.sources;
        renderSources();
      } else {
        await refreshSources();
      }
      refreshDiscoverFeeds();
      renderResults();

      state.subscriptionUrl = safe;
      dom.subscriptionUrlInput.value = safe;

      toast(
        `同步完成：新增 ${Number.isFinite(added) ? added : 0}，更新 ${
          Number.isFinite(updated) ? updated : 0
        }`,
        'success'
      );
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      dom.btnSyncSubscription.disabled = false;
    }
  }

  async function handleExportSources() {
    dom.btnExportSources.disabled = true;
    try {
      const result = await api('sourcesExportFile', 'MagnetBox Sources');
      if (!result || result.canceled) return;
      toast('源包已导出', 'success');
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      dom.btnExportSources.disabled = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 收藏 / 历史                                                          */
  /* ------------------------------------------------------------------ */

  async function openFavoritesModal() {
    if (state.locked) {
      showLock();
      return;
    }
    openModal('modal-favorites');
    switchTab(state.activeTab);
    try {
      await refreshFavoritesAndHistory();
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  async function refreshFavoritesAndHistory() {
    const settled = await Promise.allSettled([
      api('favoritesList'),
      api('historyList', 100),
    ]);

    const [favoritesRes, historyRes] = settled;

    if (favoritesRes.status === 'fulfilled') {
      state.favorites = Array.isArray(favoritesRes.value) ? favoritesRes.value : [];
      state.favoritesMap = new Map(
        state.favorites
          .filter((entry) => entry && entry.id)
          .map((entry) => [String(entry.id), entry])
      );
    }

    if (historyRes.status === 'fulfilled') {
      state.history = Array.isArray(historyRes.value) ? historyRes.value : [];
    }

    renderFavorites();
    renderHistory();
    renderResults();
  }

  async function refreshHistory() {
    try {
      const list = await api('historyList', 100);
      state.history = Array.isArray(list) ? list : [];
      if (isModalOpen('modal-favorites')) renderHistory();
    } catch (_err) {
      /* 后台刷新失败不打扰用户 */
    }
  }

  function switchTab(tab) {
    state.activeTab = tab === 'history' ? 'history' : 'favorites';

    for (const button of dom.tabButtons) {
      const active = button.getAttribute('data-tab') === state.activeTab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    }

    dom.tabFavoritesPanel.hidden = state.activeTab !== 'favorites';
    dom.tabHistoryPanel.hidden = state.activeTab !== 'history';
  }

  function miniThumb(cover) {
    const thumb = el('div', { className: 'mini-thumb' });
    const url = safeHttpUrl(cover);
    if (!url) return thumb;

    const img = el('img');
    img.setAttribute('alt', '');
    img.setAttribute('loading', 'lazy');
    img.setAttribute('referrerpolicy', 'no-referrer');
    img.addEventListener('error', () => {
      img.hidden = true;
    });
    img.setAttribute('src', url);
    thumb.appendChild(img);
    return thumb;
  }

  function renderFavorites() {
    clearNode(dom.favoritesList);

    if (!state.favorites.length) {
      dom.favoritesList.appendChild(
        el('div', {
          className: 'source-item',
          children: [
            el('div', {
              className: 'source-item-main',
              children: [
                el('div', { className: 'source-item-name', text: '还没有收藏' }),
                el('div', {
                  className: 'source-item-url',
                  text: '在结果卡片上点「收藏」，条目就会出现在这里。',
                }),
              ],
            }),
          ],
        })
      );
      return;
    }

    for (const item of state.favorites) {
      dom.favoritesList.appendChild(buildFavoriteRow(item));
    }
  }

  function buildFavoriteRow(item) {
    const data = item && typeof item === 'object' ? item : {};
    const row = el('div', { className: 'mini-item' });
    const magnets = magnetList(data);

    row.appendChild(miniThumb(data.cover));

    const main = el('div', { className: 'mini-main' });
    main.appendChild(
      el('div', { className: 'mini-title', text: data.title || '(无标题)' })
    );
    const subtitleParts = [];
    if (Array.isArray(data.codes) && data.codes.length) subtitleParts.push(String(data.codes[0]));
    if (data.sourceName) subtitleParts.push(String(data.sourceName));
    if (data.size) subtitleParts.push(String(data.size));
    main.appendChild(
      el('div', {
        className: 'mini-sub',
        text: subtitleParts.join(' · ') || '无更多信息',
      })
    );

    row.appendChild(main);

    const actions = el('div', { className: 'source-item-actions' });

    if (magnets.length) {
      actions.appendChild(
        actionButton('复制', 'btn btn-ghost btn-sm', () =>
          copyMagnet(data, magnets[0].uri)
        )
      );
      actions.appendChild(
        actionButton('下载器', 'btn btn-ghost btn-sm', () => openMagnet(magnets[0].uri))
      );
    }

    actions.appendChild(
      actionButton('移除', 'btn btn-danger btn-sm', () => handleFavoriteRemove(data))
    );

    row.appendChild(actions);
    return row;
  }

  async function handleFavoriteRemove(item) {
    const id = item && item.id ? String(item.id) : '';
    if (!id) return;

    try {
      await api('favoritesRemove', id);
      state.favoritesMap.delete(id);
      state.favorites = state.favorites.filter(
        (entry) => !entry || String(entry.id) !== id
      );
      renderFavorites();
      renderResults();
      toast('已移除收藏');
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  function buildHistoryRow(entry) {
    const data = entry && typeof entry === 'object' ? entry : {};
    const isSearch =
      data.type === 'search' &&
      typeof data.query === 'string' &&
      data.query.trim() !== '';

    const row = el('div', { className: 'mini-item' });
    const main = el('div', { className: 'mini-main' });
    const title = el('div', { className: 'mini-title' });
    const sub = el('div', { className: 'mini-sub' });

    if (isSearch) {
      title.textContent = `搜索「${data.query}」`;
      const count = Number(data.count);
      const parts = [];
      if (Number.isFinite(count)) parts.push(`${count} 条`);
      if (data.createdAt) parts.push(formatTime(data.createdAt));
      sub.textContent = parts.join(' · ');

      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');
      row.addEventListener('click', () => handleHistoryClick(data));
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          handleHistoryClick(data);
        }
      });
    } else {
      const label =
        data.title ||
        (data.type === 'copy' ? '复制磁力' : data.type ? String(data.type) : '记录');
      title.textContent = String(label);
      sub.textContent = [
        data.query ? `「${data.query}」` : '',
        data.createdAt ? formatTime(data.createdAt) : '',
      ]
        .filter(Boolean)
        .join(' · ');
    }

    main.appendChild(title);
    main.appendChild(sub);
    row.appendChild(main);
    return row;
  }

  function renderHistory() {
    clearNode(dom.historyList);

    if (!state.history.length) {
      dom.historyList.appendChild(
        el('div', {
          className: 'source-item',
          children: [
            el('div', {
              className: 'source-item-main',
              children: [
                el('div', { className: 'source-item-name', text: '还没有历史' }),
                el('div', {
                  className: 'source-item-url',
                  text: '检索和复制动作会记录在这里，方便重复使用。',
                }),
              ],
            }),
          ],
        })
      );
      return;
    }

    for (const entry of state.history) {
      dom.historyList.appendChild(buildHistoryRow(entry));
    }
  }

  function handleHistoryClick(entry) {
    if (!entry || entry.type !== 'search') return;
    const query = typeof entry.query === 'string' ? entry.query.trim() : '';
    if (!query) return;

    closeModal('modal-favorites');
    dom.searchInput.value = query;
    syncClearButton();
    dom.searchInput.focus();
    runSearch(query);
  }

  async function handleClearHistory() {
    if (!window.confirm('确定清空全部历史记录？')) return;
    try {
      await api('historyClear');
      state.history = [];
      renderHistory();
      toast('历史已清空', 'success');
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* 设置                                                                 */
  /* ------------------------------------------------------------------ */

  function syncProxyUrlWrap() {
    dom.settingProxyUrlWrap.hidden = dom.settingProxyMode.value !== 'custom';
  }

  function updatePinStatus(hasPin) {
    state.hasPin = Boolean(hasPin);
    dom.pinStatusText.textContent = state.hasPin
      ? '已设置 PIN：应用启动时需输入 PIN 解锁'
      : '尚未设置 PIN';
    updateLockButton();
  }

  function applySettingsToForm(settings) {
    const data = settings && typeof settings === 'object' ? settings : {};
    const mode = ['system', 'direct', 'custom'].includes(data.proxyMode)
      ? data.proxyMode
      : 'system';

    dom.settingProxyMode.value = mode;
    dom.settingProxyUrl.value = typeof data.proxyUrl === 'string' ? data.proxyUrl : '';
    dom.settingBlurCovers.checked = Boolean(data.blurCovers);
    if (typeof data.subscriptionUrl === 'string') state.subscriptionUrl = data.subscriptionUrl;
    if (typeof data.autoFetchDetails === 'boolean') {
      state.autoFetchDetails = data.autoFetchDetails;
    }
    if (typeof data.cleanMode === 'boolean') state.cleanMode = data.cleanMode;
    syncSubscriptionUi();
    dom.settingProxyUrlWrap.hidden = mode !== 'custom';

    state.proxyMode = mode;
    state.proxyUrl = dom.settingProxyUrl.value;

    updatePinStatus(Boolean(data.hasPin));
    applyCleanModeUi();
  }

  async function openSettingsModal() {
    if (state.locked) {
      showLock();
      return;
    }

    openModal('modal-settings');
    dom.settingPinInput.value = '';

    try {
      const settings = await api('settingsGet');
      applySettingsToForm(settings);
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  async function handleSaveSettings() {
    const proxyMode = dom.settingProxyMode.value;
    const proxyUrl = dom.settingProxyUrl.value.trim();
    const blurCovers = dom.settingBlurCovers.checked;
    const autoFetchDetails = dom.settingAutoFetchDetails
      ? dom.settingAutoFetchDetails.checked
      : state.autoFetchDetails;

    if (proxyMode === 'custom' && !proxyUrl) {
      toast('自定义代理需要填写代理地址', 'warn');
      dom.settingProxyUrl.focus();
      return;
    }

    state.autoFetchDetails = Boolean(autoFetchDetails);
    dom.btnSaveSettings.disabled = true;
    try {
      const next = await api('settingsUpdate', {
        proxyMode,
        proxyUrl,
        blurCovers,
        autoFetchDetails: Boolean(autoFetchDetails),
      });
      applySettingsToForm(next);
      state.blurCovers = Boolean(next && next.blurCovers);
      syncSubscriptionUi();
      applyBlurUi();
      renderResults();
      toast('设置已保存', 'success');
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      dom.btnSaveSettings.disabled = false;
    }
  }

  function validPin(pin) {
    return /^\d{4,8}$/.test(pin);
  }

  async function handleSetPin() {
    const pin = dom.settingPinInput.value.trim();
    if (!validPin(pin)) {
      toast('PIN 必须为 4 到 8 位数字', 'warn');
      dom.settingPinInput.focus();
      return;
    }

    dom.btnSetPin.disabled = true;
    try {
      const settings = await api('authSetPin', pin);
      const hasPin = Boolean(settings && settings.hasPin);
      updatePinStatus(hasPin);
      dom.settingPinInput.value = '';
      toast(hasPin ? 'PIN 已设置' : 'PIN 设置失败', hasPin ? 'success' : 'error');
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      dom.btnSetPin.disabled = false;
    }
  }

  async function handleClearPin() {
    if (!window.confirm('确定清除 PIN？清除后启动时不再需要解锁。')) return;

    dom.btnClearPin.disabled = true;
    try {
      const settings = await api('authSetPin', '');
      updatePinStatus(Boolean(settings && settings.hasPin));
      dom.settingPinInput.value = '';
      toast('PIN 已清除', 'success');
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      dom.btnClearPin.disabled = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 键盘                                                                 */
  /* ------------------------------------------------------------------ */


  function handleGlobalKeyDown(event) {
    if (event.key === 'Escape') {
      if (state.modalStack.length) {
        event.preventDefault();
        closeModal(state.modalStack[state.modalStack.length - 1]);
      }
      return;
    }

    if (isModalOpen('modal-lightbox')) {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepLightbox(-1);
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepLightbox(1);
        return;
      }
      return;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 事件绑定                                                             */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    dom.btnLockNow.addEventListener('click', handleLockNow);
    dom.btnBlurToggle.addEventListener('click', toggleBlur);
    dom.btnOpenFavorites.addEventListener('click', openFavoritesModal);
    dom.btnOpenSources.addEventListener('click', openSourcesModal);
    dom.btnEmptyOpenSources.addEventListener('click', openSourcesModal);
    dom.btnOpenSettings.addEventListener('click', openSettingsModal);

    dom.searchForm.addEventListener('submit', (event) => {
      event.preventDefault();
      runSearch(dom.searchInput.value);
    });

    dom.btnLoadMore.addEventListener('click', loadMoreResults);

    dom.searchInput.addEventListener('input', syncClearButton);

    dom.btnClearSearch.addEventListener('click', () => {
      dom.searchInput.value = '';
      syncClearButton();
      dom.searchInput.focus();
    });

    dom.filterPills.addEventListener('click', (event) => {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      const button = target.closest('.pill[data-filter]');
      if (!button) return;
      const filter = button.getAttribute('data-filter');
      if (!FILTERS.includes(filter)) return;
      state.filter = filter;
      renderResults();
    });

    for (const button of dom.tabButtons) {
      button.addEventListener('click', () => {
        const tab = button.getAttribute('data-tab');
        switchTab(tab);
      });
    }

    dom.btnClearHistory.addEventListener('click', handleClearHistory);

    dom.btnImportFile.addEventListener('click', handleImportFile);
    dom.btnSyncSubscription.addEventListener('click', handleSyncSubscription);
    dom.btnImportUrl.addEventListener('click', handleImportUrl);
    dom.btnImportJson.addEventListener('click', handleImportJson);
    dom.btnExportSources.addEventListener('click', handleExportSources);

    dom.settingProxyMode.addEventListener('change', syncProxyUrlWrap);
    dom.btnSaveSettings.addEventListener('click', handleSaveSettings);
    dom.btnSetPin.addEventListener('click', handleSetPin);
    dom.btnClearPin.addEventListener('click', handleClearPin);


    if (dom.btnLightboxPrev) {
      dom.btnLightboxPrev.addEventListener('click', () => stepLightbox(-1));
    }
    if (dom.btnLightboxNext) {
      dom.btnLightboxNext.addEventListener('click', () => stepLightbox(1));
    }

    dom.lockForm.addEventListener('submit', handleUnlockSubmit);
    dom.lockPinInput.addEventListener('input', () => {
      if (dom.lockError.textContent) dom.lockError.textContent = '';
    });

    document.addEventListener('click', (event) => {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      const closeBtn = target.closest('[data-close-modal]');
      if (!closeBtn) return;
      const backdrop = closeBtn.closest('.modal-backdrop');
      if (backdrop && backdrop.id) closeModal(backdrop.id);
    });

    for (const id of MODAL_IDS) {
      const backdrop = document.getElementById(id);
      if (!backdrop) continue;
      backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) closeModal(id);
      });
    }

    document.addEventListener('keydown', handleGlobalKeyDown);
  }

  /* ------------------------------------------------------------------ */
  /* 入口                                                                 */
  /* ------------------------------------------------------------------ */

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      start().catch((err) => toast(errorText(err), 'error'));
    });
  } else {
    start().catch((err) => toast(errorText(err), 'error'));
  }
})();
