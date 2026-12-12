'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStorage } = require('../src/storage');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magnetbox-storage-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, storage: createStorage(dir) };
}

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

test('importSourcePack 支持数组与源包，并按 id 合并去重', (t) => {
  const { storage } = setup(t);

  const first = storage.importSourcePack([RSS_A, TME_B]);
  assert.equal(first.added, 2);
  assert.equal(first.updated, 0);
  assert.equal(first.total, 2);
  assert.equal(first.sources.length, 2);

  const updatedRss = { ...RSS_A, name: 'RSS A Updated' };
  const second = storage.importSourcePack({
    schemaVersion: 1,
    sources: [updatedRss, RSS_C],
  });
  assert.equal(second.added, 1);
  assert.equal(second.updated, 1);
  assert.equal(second.total, 3);

  const sources = storage.getSources();
  assert.equal(sources.length, 3);
  assert.equal(
    sources.find((source) => source.id === 'rss-a').name,
    'RSS A Updated'
  );
  assert.equal(
    sources.find((source) => source.id === 'tg-b').enabled,
    true
  );

  // 数组内重复 id 只计一次。
  const deduped = storage.importSourcePack([RSS_A, { ...RSS_A, name: 'RSS A 2' }]);
  assert.equal(deduped.total, 3);
  assert.equal(
    storage.getSources().find((source) => source.id === 'rss-a').name,
    'RSS A 2'
  );
});

test('importSourcePack 拒绝非法数据源', (t) => {
  const { storage } = setup(t);
  assert.throws(
    () =>
      storage.importSourcePack([
        { id: 'bad', name: 'Bad', type: 'web_rule', list: { item: '.x' } },
      ]),
    /searchUrl/
  );
  assert.equal(storage.getSources().length, 0);
});

test('toggleSource 启停与 deleteSource 删除', (t) => {
  const { storage } = setup(t);
  storage.importSourcePack([RSS_A, TME_B]);

  const disabled = storage.toggleSource('rss-a', false);
  assert.equal(disabled.enabled, false);
  assert.equal(
    storage.getSources().find((source) => source.id === 'rss-a').enabled,
    false
  );

  const enabled = storage.toggleSource('rss-a', true);
  assert.equal(enabled.enabled, true);

  // 省略 enabled 时取反。
  const flipped = storage.toggleSource('rss-a');
  assert.equal(flipped.enabled, false);

  assert.equal(storage.toggleSource('missing', true), null);

  assert.equal(storage.deleteSource('rss-a'), true);
  assert.equal(storage.deleteSource('rss-a'), false);
  assert.deepEqual(
    storage.getSources().map((source) => source.id),
    ['tg-b']
  );
});

test('exportSourcePack 导出可再次导入的源包', (t) => {
  const { storage } = setup(t);
  storage.importSourcePack([RSS_A, TME_B]);

  const pack = storage.exportSourcePack('我的公开源');
  assert.equal(pack.schemaVersion, 1);
  assert.equal(pack.name, '我的公开源');
  assert.equal(pack.sources.length, 2);
  assert.ok(pack.exportedAt);

  const { storage: other } = setup(t);
  const result = other.importSourcePack(pack);
  assert.equal(result.added, 2);
  assert.equal(result.total, 2);
});

test('收藏 CRUD：添加、同 id 更新、删除', (t) => {
  const { storage } = setup(t);

  assert.deepEqual(storage.getFavorites(), []);

  const added = storage.addFavorite({
    id: 'item-1',
    title: 'Hello',
    magnets: [{ uri: 'magnet:?xt=urn:btih:abc' }],
  });
  assert.equal(added.id, 'item-1');
  assert.ok(added.addedAt);

  storage.addFavorite({ id: 'item-2', title: 'World' });
  storage.addFavorite({ id: 'item-1', title: 'Hello Updated' });

  const favorites = storage.getFavorites();
  assert.equal(favorites.length, 2);
  assert.equal(favorites[0].id, 'item-1');
  assert.equal(favorites[0].title, 'Hello Updated');

  assert.equal(storage.removeFavorite('item-1'), true);
  assert.equal(storage.removeFavorite('item-1'), false);
  assert.deepEqual(
    storage.getFavorites().map((favorite) => favorite.id),
    ['item-2']
  );

  assert.throws(() => storage.addFavorite({ title: 'no id' }), /id/);
});

test('历史记录：追加、限制最近 200 条、按 limit 读取、清空', (t) => {
  const { dir, storage } = setup(t);

  for (let i = 0; i < 205; i += 1) {
    storage.addHistory({ id: `h-${i}`, title: `Item ${i}` });
  }

  const recent = storage.getHistory();
  assert.equal(recent.length, 100);
  assert.equal(recent[0].id, 'h-204');

  const limited = storage.getHistory(5);
  assert.equal(limited.length, 5);
  assert.deepEqual(
    limited.map((entry) => entry.id),
    ['h-204', 'h-203', 'h-202', 'h-201', 'h-200']
  );

  assert.equal(storage.getHistory(0).length, 0);

  const raw = JSON.parse(
    fs.readFileSync(path.join(dir, 'history.json'), 'utf8')
  );
  assert.equal(raw.items.length, 200);

  assert.equal(storage.clearHistory(), true);
  assert.deepEqual(storage.getHistory(), []);
});

test('设置读写与 proxyMode 校验', (t) => {
  const { storage } = setup(t);

  assert.deepEqual(storage.getSettings(), {
    proxyMode: 'system',
    proxyUrl: '',
    blurCovers: false,
    subscriptionUrl: '',
    autoFetchDetails: true,
    cleanMode: false,
    hasPin: false,
  });

  const updated = storage.updateSettings({
    proxyMode: 'custom',
    proxyUrl: 'http://127.0.0.1:7890',
    blurCovers: true,
  });
  assert.equal(updated.proxyMode, 'custom');
  assert.equal(updated.proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(updated.blurCovers, true);

  // 部分更新不会丢失其它字段。
  storage.updateSettings({ proxyMode: 'direct' });
  const settings = storage.getSettings();
  assert.equal(settings.proxyMode, 'direct');
  assert.equal(settings.proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(settings.blurCovers, true);

  assert.throws(
    () => storage.updateSettings({ proxyMode: 'bogus' }),
    /proxyMode/
  );
});

test('subscriptionUrl 校验与保存', (t) => {
  const { storage } = setup(t);

  // 默认空串。
  assert.equal(storage.getSettings().subscriptionUrl, '');

  const saved = storage.updateSettings({
    subscriptionUrl: 'https://example.com/sources.json',
  });
  assert.equal(saved.subscriptionUrl, 'https://example.com/sources.json');
  assert.equal(
    storage.getSettings().subscriptionUrl,
    'https://example.com/sources.json'
  );

  // 前后空格会被 trim。
  storage.updateSettings({ subscriptionUrl: '  http://example.com/pack.json  ' });
  assert.equal(
    storage.getSettings().subscriptionUrl,
    'http://example.com/pack.json'
  );

  // trim 后为空串直接保存空串。
  storage.updateSettings({ subscriptionUrl: '   ' });
  assert.equal(storage.getSettings().subscriptionUrl, '');

  // 非法协议 / 非法 URL 抛错，且不覆盖已有值。
  storage.updateSettings({ subscriptionUrl: 'https://example.com/keep.json' });
  assert.throws(
    () => storage.updateSettings({ subscriptionUrl: 'ftp://example.com/pack.json' }),
    /subscriptionUrl/
  );
  assert.throws(
    () => storage.updateSettings({ subscriptionUrl: 'javascript:alert(1)' }),
    /subscriptionUrl/
  );
  assert.throws(
    () => storage.updateSettings({ subscriptionUrl: 'not a url' }),
    /subscriptionUrl/
  );
  assert.equal(
    storage.getSettings().subscriptionUrl,
    'https://example.com/keep.json'
  );
});

test('autoFetchDetails 默认 true 且可更新', (t) => {
  const { storage } = setup(t);

  assert.equal(storage.getSettings().autoFetchDetails, true);

  const off = storage.updateSettings({ autoFetchDetails: false });
  assert.equal(off.autoFetchDetails, false);
  assert.equal(storage.getSettings().autoFetchDetails, false);

  // 非布尔值按 Boolean 归一化。
  const on = storage.updateSettings({ autoFetchDetails: 1 });
  assert.equal(on.autoFetchDetails, true);
});

test('importSourcePack 透传源包内合法的 subscriptionUrl', (t) => {
  const { storage } = setup(t);

  const result = storage.importSourcePack({
    schemaVersion: 1,
    subscriptionUrl: 'https://example.com/sub.json',
    sources: [RSS_A],
  });
  assert.equal(result.added, 1);
  assert.equal(result.subscriptionUrl, 'https://example.com/sub.json');

  // 非法订阅地址不透传。
  const invalid = storage.importSourcePack({
    schemaVersion: 1,
    subscriptionUrl: 'ftp://example.com/sub.json',
    sources: [RSS_C],
  });
  assert.equal(invalid.subscriptionUrl, undefined);

  // 数组输入不涉及订阅地址。
  const arrayResult = storage.importSourcePack([TME_B]);
  assert.equal(arrayResult.subscriptionUrl, undefined);
});

test('cleanMode 默认 false、可更新且按布尔归一化', (t) => {
  const { storage } = setup(t);

  assert.equal(storage.getSettings().cleanMode, false);

  const enabled = storage.updateSettings({ cleanMode: true });
  assert.equal(enabled.cleanMode, true);
  assert.equal(storage.getSettings().cleanMode, true);

  // 非布尔值按 Boolean 归一化。
  const off = storage.updateSettings({ cleanMode: 0 });
  assert.equal(off.cleanMode, false);
  assert.equal(storage.getSettings().cleanMode, false);

  const on = storage.updateSettings({ cleanMode: 'yes' });
  assert.equal(on.cleanMode, true);

  // 部分更新不会丢失 cleanMode。
  storage.updateSettings({ blurCovers: true });
  assert.equal(storage.getSettings().cleanMode, true);
});

test('importSourcePack 透传顶层 cleanMode: true', (t) => {
  const { storage } = setup(t);

  const withClean = storage.importSourcePack({
    schemaVersion: 1,
    cleanMode: true,
    sources: [RSS_A],
  });
  assert.equal(withClean.added, 1);
  assert.equal(withClean.cleanMode, true);

  // 未声明 cleanMode 时不透传。
  const withoutClean = storage.importSourcePack({
    schemaVersion: 1,
    sources: [RSS_C],
  });
  assert.equal(withoutClean.cleanMode, undefined);

  // 仅显式 true 才透传，false 不透传。
  const cleanFalse = storage.importSourcePack({
    schemaVersion: 1,
    cleanMode: false,
    sources: [TME_B],
  });
  assert.equal(cleanFalse.cleanMode, undefined);

  // 数组输入不涉及 cleanMode。
  const arrayResult = storage.importSourcePack([RSS_A]);
  assert.equal(arrayResult.cleanMode, undefined);
});

test('PIN 设置、校验、清除，且 getSettings 不泄露 hash/salt', (t) => {
  const { dir, storage } = setup(t);

  const set = storage.setPin('1234');
  assert.equal(set.hasPin, true);

  const settings = storage.getSettings();
  assert.equal(settings.hasPin, true);
  assert.equal(Object.prototype.hasOwnProperty.call(settings, 'pinHash'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(settings, 'pinSalt'), false);

  assert.equal(storage.verifyPin('1234'), true);
  assert.equal(storage.verifyPin('9999'), false);
  assert.equal(storage.verifyPin(''), false);

  // 原始文件只保存哈希与盐，不保存明文。
  const rawText = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
  assert.equal(rawText.includes('"1234"'), false);
  const raw = JSON.parse(rawText);
  assert.equal(typeof raw.pinHash, 'string');
  assert.equal(Buffer.from(raw.pinHash, 'hex').length, 64);
  assert.equal(Buffer.from(raw.pinSalt, 'hex').length, 16);

  // 设置补丁不能覆盖 PIN。
  storage.updateSettings({ blurCovers: true, pinHash: 'deadbeef', pinSalt: 'cafe' });
  assert.equal(storage.verifyPin('1234'), true);

  // 非法 PIN。
  assert.throws(() => storage.setPin('12'), /4-8 位数字/);
  assert.throws(() => storage.setPin('abcd'), /4-8 位数字/);
  assert.throws(() => storage.setPin('123456789'), /4-8 位数字/);

  // 空串清除 PIN。
  assert.equal(storage.setPin('').hasPin, false);
  assert.equal(storage.getSettings().hasPin, false);
  assert.equal(storage.verifyPin('1234'), false);
});

test('写入为原子落盘且文件/目录权限正确', (t) => {
  const { dir, storage } = setup(t);

  storage.addFavorite({ id: 'perm', title: 'Permissions' });
  storage.updateSettings({ blurCovers: true });

  assert.equal(fs.statSync(path.join(dir, 'favorites.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'settings.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);

  // 写入完成后不残留临时文件。
  const leftovers = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);

  // 文件内容均为合法 JSON。
  for (const name of fs.readdirSync(dir)) {
    assert.doesNotThrow(() =>
      JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
    );
  }
});

test('默认数据目录取 MAGNETBOX_DATA_DIR', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'magnetbox-env-'));
  const envDir = path.join(base, 'env-data');
  const previous = process.env.MAGNETBOX_DATA_DIR;
  process.env.MAGNETBOX_DATA_DIR = envDir;

  t.after(() => {
    if (previous === undefined) delete process.env.MAGNETBOX_DATA_DIR;
    else process.env.MAGNETBOX_DATA_DIR = previous;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const storage = createStorage();
  storage.updateSettings({ blurCovers: true });

  assert.equal(storage.dataDir, path.resolve(envDir));
  assert.ok(fs.existsSync(path.join(envDir, 'settings.json')));
});
