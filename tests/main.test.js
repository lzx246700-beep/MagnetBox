'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  validateExternalUrl,
  buildProxyConfig,
  createPinGate,
  resolvePresetPaths,
  loadPresetIfEmpty,
  syncSubscriptionPack,
  ALLOWED_EXTERNAL_PROTOCOLS,
} = require('../src/main');
const { createStorage } = require('../src/storage');

const RSS_A = {
  id: 'rss-a',
  name: 'RSS A',
  type: 'rss',
  url: 'https://example.com/a.xml',
};

const TME_B = {
  id: 'tg-b',
  name: 'TG B',
  type: 'tme_web',
  channels: ['magnet_demo'],
};

const RSS_C = {
  id: 'rss-c',
  name: 'RSS C',
  type: 'rss',
  url: 'https://example.com/c.xml',
};

function makeStorage(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magnetbox-main-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return createStorage(path.join(dir, 'data'));
}

function makeJsonFetch(pack) {
  return async (url) => ({
    ok: true,
    status: 200,
    url,
    headers: { get: () => 'application/json; charset=utf-8' },
    text: async () => JSON.stringify(pack),
  });
}

/* ------------------------------------------------------------------ */
/* validateExternalUrl                                                 */
/* ------------------------------------------------------------------ */

test('validateExternalUrl：放行 http / https / magnet', () => {
  const allowed = [
    'https://example.com',
    'http://example.com/path?q=1#frag',
    'magnet:?xt=urn:btih:ABCDEF0123456789',
    'magnet:?xt=urn:btih:abcdef&dn=Some.Name&tr=udp%3A%2F%2Ftracker.example%3A80',
  ];

  for (const url of allowed) {
    assert.doesNotThrow(() => validateExternalUrl(url), `应放行：${url}`);
    assert.equal(validateExternalUrl(url), url.trim());
  }
});

test('validateExternalUrl：拒绝 file / javascript / smb / data 等协议', () => {
  const rejected = [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'smb://server/share',
    'data:text/html,<script>alert(1)</script>',
    'ftp://example.com/file',
    'about:blank',
  ];

  for (const url of rejected) {
    assert.throws(() => validateExternalUrl(url), Error, `应拒绝：${url}`);
  }
});

test('validateExternalUrl：拒绝空串与非字符串', () => {
  assert.throws(() => validateExternalUrl(''), /不能为空/);
  assert.throws(() => validateExternalUrl('   '), /不能为空/);
  assert.throws(() => validateExternalUrl(null), /字符串/);
  assert.throws(() => validateExternalUrl(undefined), /字符串/);
  assert.throws(() => validateExternalUrl(123), /字符串/);
});

test('ALLOWED_EXTERNAL_PROTOCOLS 仅包含 http / https / magnet', () => {
  for (const protocol of ['http:', 'https:', 'magnet:']) {
    assert.ok(ALLOWED_EXTERNAL_PROTOCOLS.includes(protocol));
  }
  for (const protocol of ['file:', 'javascript:', 'smb:', 'data:']) {
    assert.equal(ALLOWED_EXTERNAL_PROTOCOLS.includes(protocol), false);
  }
});

/* ------------------------------------------------------------------ */
/* buildProxyConfig                                                    */
/* ------------------------------------------------------------------ */

test('buildProxyConfig：direct / system 模式', () => {
  assert.deepEqual(buildProxyConfig({ proxyMode: 'direct' }), { mode: 'direct' });
  assert.deepEqual(buildProxyConfig({ proxyMode: 'system' }), { mode: 'system' });
  // 缺省为 system。
  assert.deepEqual(buildProxyConfig({}), { mode: 'system' });
});

test('buildProxyConfig：custom 校验并规范化代理地址', () => {
  assert.deepEqual(buildProxyConfig({ proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890' }), {
    mode: 'fixed_servers',
    proxyRules: 'http://127.0.0.1:7890',
  });

  assert.deepEqual(buildProxyConfig({ proxyMode: 'custom', proxyUrl: 'https://proxy.example.com:8443/' }), {
    mode: 'fixed_servers',
    proxyRules: 'https://proxy.example.com:8443',
  });

  assert.deepEqual(buildProxyConfig({ proxyMode: 'custom', proxyUrl: 'socks4://127.0.0.1:1080' }), {
    mode: 'fixed_servers',
    proxyRules: 'socks4://127.0.0.1:1080',
  });

  assert.deepEqual(buildProxyConfig({ proxyMode: 'custom', proxyUrl: 'socks5://127.0.0.1:1080' }), {
    mode: 'fixed_servers',
    proxyRules: 'socks5://127.0.0.1:1080',
  });
});

test('buildProxyConfig：非法 custom 代理抛错', () => {
  assert.throws(
    () => buildProxyConfig({ proxyMode: 'custom', proxyUrl: '' }),
    /proxyUrl/
  );
  assert.throws(
    () => buildProxyConfig({ proxyMode: 'custom', proxyUrl: 'ftp://127.0.0.1:21' }),
    /http\/https\/socks4\/socks5/
  );
  assert.throws(
    () => buildProxyConfig({ proxyMode: 'custom', proxyUrl: 'not a url' }),
    /非法代理地址/
  );
  assert.throws(
    () => buildProxyConfig({ proxyMode: 'unknown' }),
    /未知代理模式/
  );
});

/* ------------------------------------------------------------------ */
/* createPinGate                                                      */
/* ------------------------------------------------------------------ */

test('createPinGate：锁定时拦截业务通道、放行白名单', () => {
  const gate = createPinGate({ locked: true });

  assert.equal(gate.isLocked(), true);

  // 业务通道被拦截。
  assert.throws(() => gate.assert('sources:list'), /应用已锁定，请先输入 PIN 解锁/);
  assert.throws(() => gate.assert('search:run'), /应用已锁定/);
  assert.throws(() => gate.assert('settings:update'), /应用已锁定/);
  assert.equal(gate.allow('sources:list'), false);

  // 白名单通道放行。
  for (const channel of ['app:status', 'auth:unlock', 'auth:lock']) {
    assert.doesNotThrow(() => gate.assert(channel), `应放行：${channel}`);
    assert.equal(gate.allow(channel), true);
  }
});

test('createPinGate：解锁后放行全部通道', () => {
  const gate = createPinGate({ locked: true });
  assert.throws(() => gate.assert('favorites:list'), /应用已锁定/);

  gate.setLocked(false);
  assert.equal(gate.isLocked(), false);
  assert.doesNotThrow(() => gate.assert('favorites:list'));
  assert.doesNotThrow(() => gate.assert('sources:list'));
  assert.equal(gate.allow('search:run'), true);

  // 可再次上锁。
  gate.setLocked(true);
  assert.throws(() => gate.assert('sources:list'), /应用已锁定/);
});

test('createPinGate：默认未锁定时放行业务通道', () => {
  const gate = createPinGate();
  assert.equal(gate.isLocked(), false);
  assert.doesNotThrow(() => gate.assert('sources:list'));
  assert.equal(gate.allow('search:run'), true);

  const explicit = createPinGate(false);
  assert.equal(explicit.isLocked(), false);
  assert.doesNotThrow(() => explicit.assert('history:list'));
});

/* ------------------------------------------------------------------ */
/* resolvePresetPaths                                                 */
/* ------------------------------------------------------------------ */

test('resolvePresetPaths：按优先级返回候选路径并去重', () => {
  const envPath = path.join(path.sep, 'tmp', 'env', 'preset-sources.json');
  const exePath = '/Applications/MagnetBox.app/Contents/MacOS/MagnetBox';
  const resourcesPath = '/Applications/MagnetBox.app/Contents/Resources';

  const paths = resolvePresetPaths({ envPath, exePath, resourcesPath });

  assert.equal(paths[0], path.resolve(envPath));
  assert.ok(
    paths.includes(
      path.resolve('/Applications/MagnetBox.app/Contents/MacOS/preset-sources.json')
    )
  );
  // macOS .app 同级目录。
  assert.ok(paths.includes(path.resolve('/Applications/preset-sources.json')));
  assert.ok(
    paths.includes(
      path.resolve('/Applications/MagnetBox.app/Contents/Resources/preset-sources.json')
    )
  );
  assert.ok(
    paths.includes(path.resolve(path.join(__dirname, '..', 'preset-sources.json')))
  );
  assert.ok(
    paths.includes(
      path.resolve(path.join(__dirname, '..', 'build', 'extra', 'preset-sources.json'))
    )
  );

  // 无重复。
  assert.equal(new Set(paths).size, paths.length);
});

test('resolvePresetPaths：非 .app 路径不探测同级目录', () => {
  const exePath = '/opt/magnetbox/MagnetBox';
  const paths = resolvePresetPaths({ exePath, resourcesPath: '' });

  assert.ok(paths.includes(path.resolve('/opt/magnetbox/preset-sources.json')));
  assert.equal(paths.includes(path.resolve('/opt/preset-sources.json')), false);
});

/* ------------------------------------------------------------------ */
/* loadPresetIfEmpty                                                  */
/* ------------------------------------------------------------------ */

test('loadPresetIfEmpty：空源时导入第一个存在的预置文件', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'magnetbox-preset-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const presetPath = path.join(base, 'preset-sources.json');
  fs.writeFileSync(
    presetPath,
    JSON.stringify({
      schemaVersion: 1,
      subscriptionUrl: 'https://example.com/sub.json',
      sources: [RSS_A, TME_B],
    })
  );

  const storage = makeStorage(t);
  const result = loadPresetIfEmpty(storage, [
    path.join(base, 'missing.json'),
    presetPath,
  ]);

  assert.equal(result.imported, true);
  assert.equal(result.filePath, presetPath);
  assert.equal(result.added, 2);
  assert.equal(storage.getSources().length, 2);
  assert.equal(
    storage.getSettings().subscriptionUrl,
    'https://example.com/sub.json'
  );
});

test('loadPresetIfEmpty：已有数据源时跳过导入', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'magnetbox-preset-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const presetPath = path.join(base, 'preset-sources.json');
  fs.writeFileSync(
    presetPath,
    JSON.stringify({ schemaVersion: 1, sources: [RSS_A, TME_B] })
  );

  const storage = makeStorage(t);
  storage.importSourcePack([RSS_C]);

  const result = loadPresetIfEmpty(storage, [presetPath]);
  assert.equal(result.imported, false);
  assert.deepEqual(
    storage.getSources().map((source) => source.id),
    ['rss-c']
  );
});

test('loadPresetIfEmpty：文件不存在或内容非法时不阻塞', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'magnetbox-preset-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const storage = makeStorage(t);

  // 全部候选都不存在。
  assert.deepEqual(loadPresetIfEmpty(storage, [path.join(base, 'nope.json')]), {
    imported: false,
  });

  // 空文件被跳过。
  const emptyPath = path.join(base, 'empty.json');
  fs.writeFileSync(emptyPath, '   \n');
  assert.equal(loadPresetIfEmpty(storage, [emptyPath]).imported, false);

  // 非法 JSON 只告警。
  const badPath = path.join(base, 'bad.json');
  fs.writeFileSync(badPath, '{ not json');
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => {
    console.warn = originalWarn;
  });

  const result = loadPresetIfEmpty(storage, [badPath]);
  assert.equal(result.imported, false);
  assert.equal(storage.getSources().length, 0);
  assert.ok(warnings.some((line) => line.includes('[preset]')));
});

/* ------------------------------------------------------------------ */
/* syncSubscriptionPack                                               */
/* ------------------------------------------------------------------ */

test('syncSubscriptionPack：拉取并合并，传入地址时保存设置', async (t) => {
  const storage = makeStorage(t);
  const pack = { schemaVersion: 1, sources: [RSS_A, TME_B] };
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    return makeJsonFetch(pack)(url);
  };

  const result = await syncSubscriptionPack(
    storage,
    'https://example.com/sub.json',
    { fetchImpl }
  );

  assert.equal(result.ok, true);
  assert.equal(result.url, 'https://example.com/sub.json');
  assert.equal(result.added, 2);
  assert.equal(result.updated, 0);
  assert.equal(result.total, 2);
  assert.equal(result.sources.length, 2);
  assert.equal(fetched.length, 1);
  assert.equal(
    storage.getSettings().subscriptionUrl,
    'https://example.com/sub.json'
  );
  assert.equal(storage.getSources().length, 2);
});

test('syncSubscriptionPack：未传地址时使用设置中的订阅地址', async (t) => {
  const storage = makeStorage(t);
  storage.updateSettings({ subscriptionUrl: 'https://example.com/auto.json' });

  const result = await syncSubscriptionPack(
    storage,
    undefined,
    { fetchImpl: makeJsonFetch({ schemaVersion: 1, sources: [RSS_A] }) }
  );

  assert.equal(result.url, 'https://example.com/auto.json');
  assert.equal(result.added, 1);
  assert.equal(
    storage.getSettings().subscriptionUrl,
    'https://example.com/auto.json'
  );
});

test('syncSubscriptionPack：源包内自带 subscriptionUrl 时同步保存', async (t) => {
  const storage = makeStorage(t);
  storage.updateSettings({ subscriptionUrl: 'https://example.com/old.json' });

  await syncSubscriptionPack(storage, undefined, {
    fetchImpl: makeJsonFetch({
      schemaVersion: 1,
      subscriptionUrl: 'https://example.com/new.json',
      sources: [RSS_A],
    }),
  });

  assert.equal(
    storage.getSettings().subscriptionUrl,
    'https://example.com/new.json'
  );
});

test('syncSubscriptionPack：缺少或非法地址时拒绝', async (t) => {
  const storage = makeStorage(t);

  await assert.rejects(
    () => syncSubscriptionPack(storage),
    /未配置订阅地址/
  );

  await assert.rejects(
    () => syncSubscriptionPack(storage, 'ftp://example.com/sub.json'),
    /http\/https/
  );

  assert.equal(storage.getSources().length, 0);
});


