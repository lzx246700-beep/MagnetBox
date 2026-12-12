'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  validateHttpUrl,
  resolveRelativeUrl,
  fetchText,
} = require('../src/engine/http');

const {
  extractMagnets,
  extractCodes,
  extractStreams,
  extractExternalLinks,
} = require('../src/engine/extract');

const {
  normalizeSource,
  normalizeTmeChannel,
  buildMirrorUrls,
  fetchWithMirrors,
  clearPreferredOrigins,
  extractDiscoveredMirrors,
  searchWebRule,
  fetchWebRuleDetail,
  fetchDiscoverFeed,
  checkTmeChannel,
  searchTmeWeb,
  searchRss,
} = require('../src/engine/adapters');

const {
  searchSources,
  fetchItemDetail,
  listDiscoverFeeds,
  fetchDiscover,
  testSource,
} = require('../src/engine/runner');

/* ------------------------------------------------------------------ */
/* 离线 fetch mock                                                     */
/* ------------------------------------------------------------------ */

// 每个用例开始前清空镜像记忆，避免跨用例相互影响。
test.beforeEach(() => {
  clearPreferredOrigins();
});

function textResponse(url, body, status = 200, contentType = 'text/html; charset=utf-8') {
  return {
    ok: status >= 200 && status < 300,
    status,
    url: String(url),
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    text: async () => String(body),
  };
}

function makeFetch(handler) {
  return async (url, init) => {
    const result = await handler(String(url), init);
    if (result instanceof Error) throw result;
    return result;
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(40);
const HASH_C = 'c'.repeat(40);
const HASH_D1 = 'd'.repeat(40);
const HASH_T1 = 'e'.repeat(40);
const HASH_T2 = 'f'.repeat(40);
const HASH_RSS = '0'.repeat(40);

/* ------------------------------------------------------------------ */
/* http                                                                */
/* ------------------------------------------------------------------ */

test('http：仅接受 http/https 并规范化 URL', () => {
  assert.equal(validateHttpUrl(' https://Example.com/a '), 'https://example.com/a');
  assert.equal(validateHttpUrl('http://example.com/a?b=1'), 'http://example.com/a?b=1');

  assert.throws(() => validateHttpUrl('ftp://example.com/a'), /http\/https/i);
  assert.throws(() => validateHttpUrl('javascript:alert(1)'), /http\/https/i);
  assert.throws(() => validateHttpUrl(''), /不能为空/i);
  assert.throws(() => validateHttpUrl('not a url'), /非法 URL/i);
  assert.throws(() => validateHttpUrl(null), /字符串/i);
});

test('http：相对链接 / 协议相对链接解析，非法输入返回空串', () => {
  assert.equal(
    resolveRelativeUrl('https://example.com/a/b', '../c'),
    'https://example.com/c'
  );
  assert.equal(
    resolveRelativeUrl('https://example.com/a/b', '/d?x=1'),
    'https://example.com/d?x=1'
  );
  assert.equal(
    resolveRelativeUrl('https://example.com/a/b', '//cdn.example.com/x.jpg'),
    'https://cdn.example.com/x.jpg'
  );
  assert.equal(resolveRelativeUrl('https://example.com/a', 'javascript:void(0)'), '');
  assert.equal(resolveRelativeUrl('not-a-url', '/x'), '');
  assert.equal(resolveRelativeUrl('https://example.com/a', ''), '');
});

test('http：fetchText 使用注入 fetchImpl，并按 maxBytes 截断', async () => {
  const calls = [];
  const fetchImpl = makeFetch(async (url) => {
    calls.push(url);
    return textResponse(url, 'hello world');
  });

  const res = await fetchText('https://ok.test/a', { fetchImpl, maxBytes: 5 });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.url, 'https://ok.test/a');
  assert.equal(res.text, 'hello');
  assert.equal(calls.length, 1);

  await assert.rejects(() => fetchText('ftp://bad.test/a', { fetchImpl }), /http\/https/i);
});

test('http：非 2xx 响应标记 ok=false', async () => {
  const fetchImpl = makeFetch(async (url) => textResponse(url, 'nope', 500));
  const res = await fetchText('https://bad.test/x', { fetchImpl });
  assert.equal(res.ok, false);
  assert.equal(res.status, 500);
});

/* ------------------------------------------------------------------ */
/* extract                                                             */
/* ------------------------------------------------------------------ */

test('extract：磁力链接去重、hash 归一化、dn 与体积标签', () => {
  const html = `
    <div>SSIS-001 4K 中字 4.2GB</div>
    <a href="magnet:?xt=urn:btih:${HASH_A}&dn=Movie%20A">m1</a>
    <a href="magnet:?xt=urn:btih:${HASH_A.toUpperCase()}&dn=Movie%20A">dup</a>
    <div>${HASH_B} 1080P 850MB</div>
    <a href="magnet:?xt=urn:btih:${HASH_B}&dn=Movie%20B">m2</a>
  `;

  const magnets = extractMagnets(html);
  assert.equal(magnets.length, 2);
  assert.equal(magnets[0].hash, HASH_A);
  assert.equal(magnets[0].name, 'Movie A');
  assert.equal(magnets[0].size, '4.2GB');
  assert.deepEqual(magnets[0].tags, ['4K', '中字']);
  assert.equal(magnets[1].hash, HASH_B);
  assert.equal(magnets[1].size, '850MB');
  assert.ok(magnets[1].tags.includes('1080P'));
});

test('extract：编号识别（含 FC2）、去重与上限', () => {
  assert.deepEqual(extractCodes('SSIS-001 and ssis-001 plus ABP-123'), [
    'SSIS-001',
    'ABP-123',
  ]);
  assert.deepEqual(extractCodes('fc2-ppv-1234567'), ['FC2-PPV-1234567']);

  const codes = extractCodes('UTF-8 ISO-1 SHA-256 SSIS-001 ABP-002 ABC-003 XYZ-004 DEF-005 GHI-006 JKL-007');
  assert.ok(!codes.includes('UTF-8'));
  assert.ok(!codes.includes('ISO-1'));
  assert.ok(!codes.includes('SHA-256'));
  assert.equal(codes.length, 6);
  assert.equal(codes[0], 'SSIS-001');
});

test('extract：播放直链与公开外链', () => {
  const html = `
    <video src="https://cdn.test/v/1.mp4"></video>
    <a href="https://cdn.test/hls/2.m3u8,">hls</a>
    <a href="https://cdn.test/page.html">page</a>
    <a href="https://pan.quark.cn/s/abc">夸克</a>
    <a href="https://t.me/chan/5">TG</a>
    <a href="https://github.com/x">gh</a>
  `;

  assert.deepEqual(extractStreams(html), [
    'https://cdn.test/v/1.mp4',
    'https://cdn.test/hls/2.m3u8',
  ]);

  const links = extractExternalLinks(html);
  assert.equal(links.length, 2);
  assert.ok(links.some((link) => link.url.includes('pan.quark.cn')));
  assert.ok(links.some((link) => link.url.includes('t.me') && link.label === 'TG'));
});

/* ------------------------------------------------------------------ */
/* web_rule                                                            */
/* ------------------------------------------------------------------ */

const WEB_SOURCE = {
  id: 'demo',
  name: 'Demo 站',
  type: 'web_rule',
  enabled: true,
  searchUrl: 'https://demo.test/search?q={q}&page={page}',
  list: {
    item: '.result',
    title: '.name',
    detailUrl: 'a.more@data-href||href',
    cover: 'img@data-src||src',
    date: 'time@datetime',
    size: '.size',
  },
  detail: {
    magnetSelector: ['a.magnet@href'],
    size: '.detail-size',
    date: 'time@datetime',
  },
};

const WEB_LIST_HTML = `
<html><body>
  <div class="result">
    <a class="more" data-href="" href="/post/1">详情</a>
    <div class="name">SSIS-001 Sample</div>
    <img data-src="/cover/1.jpg" src="/fallback.jpg">
    <time datetime="2026-01-02"></time>
    <div class="size">1.2GB</div>
  </div>
  <div class="result">
    <a class="more" data-href="/post/2" href="/bad">详情</a>
    <div class="name">ABP-123 Second</div>
    <img src="/cover/2.jpg">
  </div>
</body></html>`;

function webFetch(url) {
  if (url.includes('/post/2')) {
    return textResponse(
      url,
      `<html><body>
        <h1>ABP-123 Detail</h1>
        <div class="detail-size">3.6GB</div>
        <time datetime="2026-01-04T00:00:00Z"></time>
        <a class="magnet" href="magnet:?xt=urn:btih:${HASH_D1}&dn=ABP-123">m</a>
        <a href="https://t.me/chan/5">频道</a>
      </body></html>`
    );
  }
  return textResponse(url, WEB_LIST_HTML);
}

test('web_rule：列表解析、attr1||attr2 属性回退、相对链接、编号识别', async () => {
  const fetchImpl = makeFetch(async (url) => webFetch(url));
  const items = await searchWebRule(WEB_SOURCE, 'test', { fetchImpl });

  assert.equal(items.length, 2);

  assert.equal(items[0].title, 'SSIS-001 Sample');
  assert.equal(items[0].detailUrl, 'https://demo.test/post/1');
  assert.equal(items[0].cover, 'https://demo.test/cover/1.jpg');
  assert.equal(items[0].date, '2026-01-02');
  assert.equal(items[0].size, '1.2GB');
  assert.deepEqual(items[0].codes, ['SSIS-001']);
  assert.equal(items[0].needsDetail, true);

  // data-href 优先于 href
  assert.equal(items[1].detailUrl, 'https://demo.test/post/2');
  // data-src 为空时回退 href/src
  assert.equal(items[1].cover, 'https://demo.test/cover/2.jpg');
  assert.deepEqual(items[1].codes, ['ABP-123']);
});

test('web_rule：详情页解析磁力 / 体积 / 日期 / 外链', async () => {
  const fetchImpl = makeFetch(async (url) => webFetch(url));
  const detail = await fetchWebRuleDetail(WEB_SOURCE, 'https://demo.test/post/2', {
    fetchImpl,
  });

  assert.equal(detail.detailUrl, 'https://demo.test/post/2');
  assert.equal(detail.magnets.length, 1);
  assert.equal(detail.magnets[0].hash, HASH_D1);
  assert.equal(detail.size, '3.6GB');
  assert.equal(detail.date, '2026-01-04');
  assert.deepEqual(detail.codes, ['ABP-123']);
  assert.ok(detail.externalLinks.some((link) => link.url.includes('t.me')));
});

test('runner.fetchItemDetail：按需拉取并合并，needsDetail 置 false', async () => {
  const fetchImpl = makeFetch(async (url) => webFetch(url));
  const items = await searchWebRule(WEB_SOURCE, 'test', { fetchImpl });

  const detailed = await fetchItemDetail(WEB_SOURCE, items[1], { fetchImpl });

  assert.equal(detailed.needsDetail, false);
  assert.equal(detailed.magnets.length, 1);
  assert.equal(detailed.magnets[0].hash, HASH_D1);
  assert.equal(detailed.size, '3.6GB');
  assert.equal(detailed.date, '2026-01-04');
  assert.ok(detailed.externalLinks.some((link) => link.url.includes('t.me')));
  // 不改动原条目
  assert.equal(items[1].needsDetail, true);
  assert.equal(items[1].magnets.length, 0);

  // 已补全的条目不再重复请求
  const noFetch = async () => {
    throw new Error('不应再发起请求');
  };
  const again = await fetchItemDetail(WEB_SOURCE, detailed, { fetchImpl: noFetch });
  assert.equal(again.magnets.length, 1);
  assert.equal(again.needsDetail, false);
});

/* ------------------------------------------------------------------ */
/* web_rule 多页检索                                                    */
/* ------------------------------------------------------------------ */

const PAGED_SOURCE = {
  id: 'paged',
  name: 'Paged 站',
  type: 'web_rule',
  enabled: true,
  searchUrl: 'https://paged.test/search?q={q}&page={page}',
  list: {
    item: '.result',
    title: '.name',
    detailUrl: 'a.more@href',
  },
};

function pagedListHtml(entries) {
  const rows = entries
    .map(
      (entry) => `<div class="result">
        <a class="more" href="${entry.href}">详情</a>
        <div class="name">${entry.title}</div>
      </div>`
    )
    .join('');
  return `<html><body>${rows}</body></html>`;
}

function pageOf(url) {
  return new URL(url).searchParams.get('page');
}

test('web_rule：maxPages 多页抓取并跨页合并去重', async () => {
  const calls = [];
  const pages = {
    1: [
      { href: '/p/1', title: 'Page1 A' },
      { href: '/p/2', title: 'Page1 B' },
    ],
    2: [
      { href: '/p/2', title: 'Page1 B (duplicate)' },
      { href: '/p/3', title: 'Page2 C' },
    ],
    3: [{ href: '/p/4', title: 'Page3 D' }],
  };

  const fetchImpl = makeFetch(async (url) => {
    calls.push(url);
    return textResponse(url, pagedListHtml(pages[pageOf(url)] || []));
  });

  const items = await searchWebRule(PAGED_SOURCE, 'q', { fetchImpl, maxPages: 3 });

  assert.equal(calls.length, 3);
  assert.deepEqual(
    items.map((item) => item.detailUrl),
    [
      'https://paged.test/p/1',
      'https://paged.test/p/2',
      'https://paged.test/p/3',
      'https://paged.test/p/4',
    ]
  );
  // 跨页 id 唯一且带页码
  const ids = items.map((item) => item.id);
  assert.deepEqual(ids, ['paged:1:1', 'paged:1:2', 'paged:2:2', 'paged:3:1']);
  assert.equal(new Set(ids).size, ids.length);
});

test('web_rule：空页提前停止翻页，不浪费后续请求', async () => {
  let requests = 0;
  const fetchImpl = makeFetch(async (url) => {
    requests += 1;
    const page = pageOf(url);
    if (page === '2') return textResponse(url, pagedListHtml([]));
    return textResponse(
      url,
      pagedListHtml([{ href: `/p/${page}`, title: `T${page}` }])
    );
  });

  const items = await searchWebRule(PAGED_SOURCE, 'q', { fetchImpl, maxPages: 5 });

  assert.equal(requests, 2);
  assert.equal(items.length, 1);
});

test('web_rule：整页重复（站点忽略 page 参数）时提前停止', async () => {
  let requests = 0;
  const html = pagedListHtml([{ href: '/p/1', title: 'Only' }]);
  const fetchImpl = makeFetch(async (url) => {
    requests += 1;
    return textResponse(url, html);
  });

  const items = await searchWebRule(PAGED_SOURCE, 'q', { fetchImpl, maxPages: 5 });

  assert.equal(requests, 2);
  assert.equal(items.length, 1);
  assert.equal(items[0].detailUrl, 'https://paged.test/p/1');
});

test('web_rule：第 2 页返回 404 时保留第 1 页结果不整体报错', async () => {
  let requests = 0;
  const fetchImpl = makeFetch(async (url) => {
    requests += 1;
    if (pageOf(url) === '2') return textResponse(url, 'Not Found', 404);
    return textResponse(
      url,
      pagedListHtml([{ href: '/p/1', title: 'First' }])
    );
  });

  const items = await searchWebRule(PAGED_SOURCE, 'q', { fetchImpl, maxPages: 3 });

  assert.equal(requests, 2);
  assert.equal(items.length, 1);
  assert.equal(items[0].detailUrl, 'https://paged.test/p/1');
});

test('web_rule：搜索地址无 {page} 时只抓一页', async () => {
  let requests = 0;
  const fetchImpl = makeFetch(async (url) => {
    requests += 1;
    return textResponse(url, pagedListHtml([{ href: '/p/1', title: 'Only' }]));
  });

  const items = await searchWebRule(
    Object.assign({}, PAGED_SOURCE, { searchUrl: 'https://paged.test/search?q={q}' }),
    'q',
    { fetchImpl, maxPages: 5 }
  );

  assert.equal(requests, 1);
  assert.equal(items.length, 1);
});

/* ------------------------------------------------------------------ */
/* tme_web                                                             */
/* ------------------------------------------------------------------ */

const TME_SOURCE = {
  id: 'tg',
  name: 'TG 频道',
  type: 'tme_web',
  channels: ['@demo_chan'],
};

const TME_HTML = `
<html><body>
  <div class="tgme_widget_message_wrap">
    <div class="tgme_widget_message" data-post="demo_chan/12">
      <div class="tgme_widget_message_text">Release SSIS-002 magnet:?xt=urn:btih:${HASH_T1}&dn=SSIS-002</div>
      <video src="https://cdn.test/v/12.mp4"></video>
      <time datetime="2026-02-01T10:00:00+00:00"></time>
    </div>
  </div>
  <div class="tgme_widget_message_wrap">
    <div class="tgme_widget_message" data-post="demo_chan/13">
      <div class="tgme_widget_message_text">MEDIA IS TOO BIG for this file 1080P</div>
      <time datetime="2026-02-02T10:00:00+00:00"></time>
    </div>
  </div>
</body></html>`;

test('tme_web：频道名归一化', () => {
  assert.equal(normalizeTmeChannel('@demo_chan').name, 'demo_chan');
  assert.equal(normalizeTmeChannel('https://t.me/s/demo_chan?q=x').name, 'demo_chan');
  assert.equal(normalizeTmeChannel('t.me/demo_chan').url, 'https://t.me/s/demo_chan');
  assert.throws(() => normalizeTmeChannel('bad name!'));
});

test('tme_web：直出视频 / MEDIA IS TOO BIG / 受限频道', async () => {
  const fetchImpl = makeFetch(async (url) => textResponse(url, TME_HTML));
  const items = await searchTmeWeb(TME_SOURCE, 'test', { fetchImpl });

  assert.equal(items.length, 2);

  assert.equal(items[0].mediaStatus, 'playable_tg');
  assert.equal(items[0].magnets.length, 1);
  assert.equal(items[0].magnets[0].hash, HASH_T1);
  assert.ok(items[0].streams.includes('https://cdn.test/v/12.mp4'));
  assert.equal(items[0].date, '2026-02-01');
  assert.equal(items[0].msgUrl, 'https://t.me/demo_chan/12');
  assert.deepEqual(items[0].codes, ['SSIS-002']);

  assert.equal(items[1].mediaStatus, 'tg_too_big');

  // 受限频道：体检返回 restricted，检索返回空列表
  const restrictedFetch = makeFetch(async (url) =>
    textResponse(
      url,
      `<html><body>This channel can't be displayed because it was used to spread pornographic content.</body></html>`
    )
  );
  const check = await checkTmeChannel('demo_chan', { fetchImpl: restrictedFetch });
  assert.equal(check.ok, false);
  assert.equal(check.status, 'restricted');

  const restrictedItems = await searchTmeWeb(TME_SOURCE, 'test', {
    fetchImpl: restrictedFetch,
  });
  assert.deepEqual(restrictedItems, []);
});

/* ------------------------------------------------------------------ */
/* rss                                                                 */
/* ------------------------------------------------------------------ */

const RSS_SOURCE = {
  id: 'feed',
  name: 'Demo Feed',
  type: 'rss',
  url: 'https://feed.test/rss',
};

const RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Demo Feed</title>
    <item>
      <title>Release SSIS-003</title>
      <link>/item/3</link>
      <description><![CDATA[<p>Download magnet:?xt=urn:btih:${HASH_RSS}&dn=SSIS-003 3.4GB</p>]]></description>
      <pubDate>Mon, 05 Jan 2026 00:00:00 GMT</pubDate>
      <enclosure url="https://cdn.test/3.mp4" type="video/mp4" length="1048576" />
    </item>
    <item>
      <title>Other Release</title>
      <link>https://feed.test/item/4</link>
      <description>nothing here</description>
    </item>
  </channel>
</rss>`;

test('rss：磁力 / enclosure 播放直链 / 体积 / 日期 / 相对链接 / 关键词过滤', async () => {
  const fetchImpl = makeFetch(async (url) =>
    textResponse(url, RSS_XML, 200, 'application/rss+xml; charset=utf-8')
  );

  const items = await searchRss(RSS_SOURCE, 'SSIS-003', { fetchImpl });
  assert.equal(items.length, 1);

  const item = items[0];
  assert.equal(item.title, 'Release SSIS-003');
  assert.equal(item.detailUrl, 'https://feed.test/item/3');
  assert.equal(item.date, '2026-01-05');
  assert.equal(item.size, '1MB');
  assert.equal(item.magnets.length, 1);
  assert.equal(item.magnets[0].hash, HASH_RSS);
  assert.deepEqual(item.streams, ['https://cdn.test/3.mp4']);
  assert.deepEqual(item.codes, ['SSIS-003']);

  const all = await searchRss(RSS_SOURCE, '', { fetchImpl });
  assert.equal(all.length, 2);
});

/* ------------------------------------------------------------------ */
/* runner: searchSources                                               */
/* ------------------------------------------------------------------ */

function simpleSource(id) {
  return {
    id,
    name: `源 ${id}`,
    type: 'web_rule',
    enabled: true,
    searchUrl: `https://${id}.test/search?q={q}`,
    list: { item: '.item', title: '.title' },
  };
}

function oneItemHtml(index, hash) {
  return `<html><body><div class="item">
    <div class="title">demo release ${index}</div>
    <a href="magnet:?xt=urn:btih:${hash}&dn=demo">m</a>
  </div></body></html>`;
}

test('runner.searchSources：并发上限 6 且全部源完成', async () => {
  let active = 0;
  let maxActive = 0;

  const fetchImpl = makeFetch(async (url) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(60);
    active -= 1;
    const index = url.match(/https:\/\/(s\d)\.test/)[1];
    return textResponse(url, oneItemHtml(index, HASH_A));
  });

  const sources = Array.from({ length: 6 }, (_v, i) => simpleSource(`s${i}`));
  const result = await searchSources(sources, 'demo', { fetchImpl });

  assert.ok(maxActive <= 6, `并发数应 <= 6，实际 ${maxActive}`);
  assert.ok(maxActive >= 2, `应发生并发，实际 ${maxActive}`);
  assert.equal(result.query, 'demo');
  assert.equal(result.sourceReports.length, 6);
  assert.ok(result.sourceReports.every((report) => report.ok && report.count === 1));
  assert.ok(
    result.sourceReports.every(
      (report) =>
        report.id &&
        report.name &&
        report.type === 'web_rule' &&
        report.error === '' &&
        Number.isFinite(report.durationMs)
    )
  );
});

test('runner.searchSources：单源失败不影响其它源，enabled=false 跳过', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url.includes('ok1.test')) {
      return textResponse(url, oneItemHtml(1, HASH_B));
    }
    if (url.includes('ok2.test')) {
      return textResponse(url, oneItemHtml(2, HASH_C));
    }
    return textResponse(url, 'boom', 500);
  });

  const sources = [simpleSource('ok1'), simpleSource('bad'), simpleSource('ok2')];
  sources.push(Object.assign(simpleSource('off'), { enabled: false }));

  const result = await searchSources(sources, 'demo', { fetchImpl });

  assert.equal(result.sourceReports.length, 3);
  const bad = result.sourceReports.find((report) => report.id === 'bad');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /HTTP 500/);
  assert.equal(bad.count, 0);

  const good = result.sourceReports.filter((report) => report.ok);
  assert.equal(good.length, 2);
  assert.equal(result.items.length, 2);
});

test('runner.searchSources：结果按磁力/可播放优先排序并跨源去重', async () => {
  const fetchImpl = makeFetch(async (url) => {
    if (url.includes('a.test')) {
      return textResponse(
        url,
        `<html><body><div class="item"><div class="title">Alpha demo</div>
         <a href="magnet:?xt=urn:btih:${HASH_C}&dn=alpha">m</a></div></body></html>`
      );
    }
    if (url.includes('b.test')) {
      return textResponse(
        url,
        `<html><body><div class="item"><div class="title">Beta demo</div>
         <a href="magnet:?xt=urn:btih:${HASH_C}&dn=beta">m</a></div></body></html>`
      );
    }
    if (url.includes('c.test')) {
      return textResponse(
        url,
        `<html><body><div class="item"><div class="title">Gamma demo SSIS-001</div></div></body></html>`
      );
    }
    return textResponse(
      url,
      `<html><body><div class="item"><div class="title">Demo SSIS-999</div></div></body></html>`
    );
  });

  const result = await searchSources(
    [simpleSource('a'), simpleSource('b'), simpleSource('c'), simpleSource('d')],
    'demo',
    { fetchImpl }
  );

  // a / b 同一磁力 hash 合并成一条
  assert.equal(result.items.length, 3);
  assert.equal(result.items[0].magnets.length, 1);
  assert.equal(result.items[0].magnets[0].hash, HASH_C);
  assert.match(result.items[0].title, /demo/i);

  const totalMagnets = result.items.reduce(
    (count, item) => count + item.magnets.length,
    0
  );
  assert.equal(totalMagnets, 1);
});

test('runner.searchSources：带 {page} 源命中 >= 10 条时标记 hasMore', async () => {
  const source = Object.assign(simpleSource('pg'), {
    searchUrl: 'https://pg.test/search?q={q}&page={page}',
  });

  const manyFetch = makeFetch(async (url) =>
    textResponse(
      url,
      `<html><body>${Array.from(
        { length: 10 },
        (_v, i) => `<div class="item"><div class="title">demo ${i}</div></div>`
      ).join('')}</body></html>`
    )
  );
  const many = await searchSources([source], 'demo', { fetchImpl: manyFetch });
  assert.equal(many.items.length, 10);
  assert.equal(many.hasMore, true);

  const fewFetch = makeFetch(async (url) =>
    textResponse(
      url,
      `<html><body>${Array.from(
        { length: 3 },
        (_v, i) => `<div class="item"><div class="title">demo ${i}</div></div>`
      ).join('')}</body></html>`
    )
  );
  const few = await searchSources([source], 'demo', { fetchImpl: fewFetch });
  assert.equal(few.items.length, 3);
  assert.equal(few.hasMore, false);
});

/* ------------------------------------------------------------------ */
/* runner: testSource                                                  */
/* ------------------------------------------------------------------ */

test('runner.testSource：web_rule 体检成功 / 列表为空 / 请求失败 / 非法配置', async () => {
  const okFetch = makeFetch(async (url) => textResponse(url, WEB_LIST_HTML));
  const okResult = await testSource(WEB_SOURCE, 'test', { fetchImpl: okFetch });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.status, 'ok');
  assert.equal(okResult.sampleCount, 2);
  assert.equal(okResult.magnetCount, 0);
  assert.match(okResult.message, /2 条/);
  assert.ok(Number.isFinite(okResult.durationMs));

  const emptyFetch = makeFetch(async (url) => textResponse(url, '<html><body></body></html>'));
  const emptyResult = await testSource(WEB_SOURCE, 'test', { fetchImpl: emptyFetch });
  assert.equal(emptyResult.ok, true);
  assert.equal(emptyResult.status, 'empty');
  assert.equal(emptyResult.sampleCount, 0);

  const failFetch = makeFetch(async (url) => textResponse(url, 'boom', 500));
  const failResult = await testSource(WEB_SOURCE, 'test', { fetchImpl: failFetch });
  assert.equal(failResult.ok, false);
  assert.equal(failResult.status, 'error');
  assert.match(failResult.message, /HTTP 500/);

  const invalid = await testSource({ id: 'x', type: 'web_rule', list: { item: '.i' } });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 'invalid');
});

test('runner.testSource：tme_web / rss 体检统计磁力数量', async () => {
  const tmeFetch = makeFetch(async (url) => textResponse(url, TME_HTML));
  const tmeResult = await testSource(TME_SOURCE, 'test', { fetchImpl: tmeFetch });
  assert.equal(tmeResult.ok, true);
  assert.equal(tmeResult.status, 'ok');
  assert.equal(tmeResult.sampleCount, 2);
  assert.equal(tmeResult.magnetCount, 1);

  const rssFetch = makeFetch(async (url) =>
    textResponse(url, RSS_XML, 200, 'application/rss+xml; charset=utf-8')
  );
  const rssResult = await testSource(RSS_SOURCE, '', { fetchImpl: rssFetch });
  assert.equal(rssResult.ok, true);
  assert.equal(rssResult.status, 'ok');
  assert.equal(rssResult.sampleCount, 2);
  assert.equal(rssResult.magnetCount, 1);
});

/* ------------------------------------------------------------------ */
/* 源规范化冒烟                                                        */
/* ------------------------------------------------------------------ */

test('adapters.normalizeSource：web_rule 缺 searchUrl 时报错', () => {
  assert.throws(() => normalizeSource({ id: 'x', type: 'web_rule', list: { item: '.i' } }), /searchUrl/);
  assert.throws(() => normalizeSource({ id: 'x', type: 'rss' }), /url/);
  assert.throws(() => normalizeSource({ id: 'x', type: 'tme_web' }), /频道/);
});

/* ------------------------------------------------------------------ */
/* mirrors 多镜像容灾                                                   */
/* ------------------------------------------------------------------ */

const MIRROR_SOURCE = {
  id: 'mirror',
  name: 'Mirror 站',
  type: 'web_rule',
  searchUrl: 'https://example.org/search?q={q}',
  mirrors: [
    'https://mirror.example.org',
    'https://mirror.example.org/dup-path',
    'ftp://bad.example',
    'not a url',
  ],
  list: { item: '.row', title: '.title', detailUrl: 'a@href' },
  detail: { magnetSelector: ['a.magnet@href'] },
};

test('adapters.normalizeSource：mirrors 归一化为 origin、去重、兼容 fallbackUrls', () => {
  const src = normalizeSource(MIRROR_SOURCE);
  assert.deepEqual(src.mirrors, ['https://mirror.example.org']);

  const viaFallback = normalizeSource({
    id: 'fb',
    type: 'web_rule',
    searchUrl: 'https://example.org/s?q={q}',
    fallbackUrls: ['https://m1.example.org/x', 'https://m2.example.org'],
    list: { item: '.i' },
  });
  assert.deepEqual(viaFallback.mirrors, [
    'https://m1.example.org',
    'https://m2.example.org',
  ]);
});

test('adapters.buildMirrorUrls：保留 pathname + search，仅替换 origin', () => {
  assert.deepEqual(
    buildMirrorUrls('https://example.org/search?q=x', [
      'https://mirror.example.org',
      'https://example.org',
    ]),
    [
      'https://example.org/search?q=x',
      'https://mirror.example.org/search?q=x',
    ]
  );
  assert.deepEqual(buildMirrorUrls('not-a-url', ['https://mirror.example.org']), []);
});

test('adapters.fetchWithMirrors：5xx/403/404 与网络错误才切镜像，400 直接返回', async () => {
  const okCalls = [];
  const okMirror = makeFetch(async (url) => {
    okCalls.push(url);
    if (url.startsWith('https://example.org')) {
      return textResponse(url, 'boom', 500);
    }
    return textResponse(url, 'ok', 200);
  });
  const okRes = await fetchWithMirrors(
    'https://example.org/a?x=1',
    ['https://mirror.example.org'],
    { fetchImpl: okMirror }
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.url, 'https://mirror.example.org/a?x=1');
  assert.equal(okCalls.length, 2);

  // 上一个子用例已记忆镜像，这里清空以验证主站优先的原顺序。
  clearPreferredOrigins();

  const errCalls = [];
  const errMirror = makeFetch(async (url) => {
    errCalls.push(url);
    if (url.startsWith('https://example.org')) throw new Error('network down');
    return textResponse(url, 'ok', 200);
  });
  const errRes = await fetchWithMirrors(
    'https://example.org/a',
    ['https://mirror.example.org'],
    { fetchImpl: errMirror }
  );
  assert.equal(errRes.ok, true);
  assert.equal(errCalls.length, 2);

  clearPreferredOrigins();

  const badCalls = [];
  const badFetch = makeFetch(async (url) => {
    badCalls.push(url);
    return textResponse(url, 'bad', 400);
  });
  const badRes = await fetchWithMirrors(
    'https://example.org/a',
    ['https://mirror.example.org'],
    { fetchImpl: badFetch }
  );
  assert.equal(badRes.status, 400);
  // 400 不在重试集内，不应请求镜像
  assert.equal(badCalls.length, 1);
});

const MIRROR_LIST_HTML = `
<html><body>
  <div class="row">
    <a href="https://example.org/post/1">详情</a>
    <div class="title">SSIS-001 Mirror</div>
  </div>
</body></html>`;

const MIRROR_DETAIL_HTML = `
<html><body>
  <h1>SSIS-001 Mirror Detail</h1>
  <a class="magnet" href="magnet:?xt=urn:btih:${HASH_A}&dn=Mirror">m</a>
</body></html>`;

test('mirrors 容灾：主站 500 切镜像取列表，详情网络失败切镜像补全', async () => {
  const seen = [];
  const fetchImpl = makeFetch(async (url) => {
    seen.push(url);
    const parsed = new URL(url);
    const host = parsed.hostname;

    if (parsed.pathname === '/search') {
      if (host === 'example.org') return textResponse(url, 'boom', 500);
      if (host === 'mirror.example.org') return textResponse(url, MIRROR_LIST_HTML);
    }
    if (parsed.pathname === '/post/1') {
      if (host === 'example.org') throw new Error('connect timeout');
      if (host === 'mirror.example.org') return textResponse(url, MIRROR_DETAIL_HTML);
    }
    return textResponse(url, 'not found', 404);
  });

  const items = await searchWebRule(MIRROR_SOURCE, 'test', { fetchImpl });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'SSIS-001 Mirror');
  assert.equal(items[0].detailUrl, 'https://example.org/post/1');
  assert.equal(items[0].magnets.length, 0);
  assert.equal(items[0].needsDetail, true);

  const detailed = await fetchItemDetail(MIRROR_SOURCE, items[0], { fetchImpl });
  assert.equal(detailed.needsDetail, false);
  assert.equal(detailed.magnets.length, 1);
  assert.equal(detailed.magnets[0].hash, HASH_A);

  // 主站与镜像都被访问过
  assert.ok(seen.some((url) => url.startsWith('https://example.org/search')));
  assert.ok(seen.some((url) => url.startsWith('https://mirror.example.org/search')));
  assert.ok(seen.some((url) => url.startsWith('https://mirror.example.org/post/1')));
});

/* ------------------------------------------------------------------ */
/* 详情页剧照预览 gallerySelector                                       */
/* ------------------------------------------------------------------ */

const GALLERY_SOURCE = {
  id: 'gal',
  name: 'Gallery 站',
  type: 'web_rule',
  searchUrl: 'https://example.org/list?q={q}',
  list: { item: '.row', title: '.title', detailUrl: 'a@href' },
  detail: {
    magnetSelector: ['a.magnet@href'],
    gallerySelector: ['a.shot@href', '.shot-img@data-original||src'],
  },
};

const GALLERY_DETAIL_HTML = `
<html><body>
  <h1>Gallery Detail</h1>
  <a class="magnet" href="magnet:?xt=urn:btih:${HASH_A}&dn=G">m</a>
  <div class="gallery">
    <a class="shot" href="/g/1"><img data-original="/t/1.jpg"></a>
    <a class="shot" href="/g/1"><img data-original="/t/1-dup.jpg"></a>
    <a class="shot" href="/g/2"></a>
    <a class="shot" href="https://cdn.example.org/g/5"><img src="https://cdn.example.org/t/5.jpg"></a>
    <img class="shot-img" data-original="/t/3.jpg">
    <img class="shot-img" src="/t/4.jpg">
  </div>
</body></html>`;

function galleryFetch() {
  return makeFetch(async (url) => textResponse(url, GALLERY_DETAIL_HTML));
}

test('gallerySelector：a@href + 内嵌 img 缩略图、去重、缺省 thumb 等于 url', async () => {
  const detail = await fetchWebRuleDetail(
    GALLERY_SOURCE,
    'https://example.org/detail/1',
    { fetchImpl: galleryFetch() }
  );

  assert.equal(detail.previews.length, 5);
  assert.deepEqual(detail.previews[0], {
    url: 'https://example.org/g/1',
    thumb: 'https://example.org/t/1.jpg',
  });
  assert.deepEqual(detail.previews[1], {
    url: 'https://example.org/g/2',
    thumb: 'https://example.org/g/2',
  });
  assert.deepEqual(detail.previews[2], {
    url: 'https://cdn.example.org/g/5',
    thumb: 'https://cdn.example.org/t/5.jpg',
  });
  assert.deepEqual(detail.previews[3], {
    url: 'https://example.org/t/3.jpg',
    thumb: 'https://example.org/t/3.jpg',
  });
  assert.deepEqual(detail.previews[4], {
    url: 'https://example.org/t/4.jpg',
    thumb: 'https://example.org/t/4.jpg',
  });

  const urls = detail.previews.map((entry) => entry.url);
  assert.equal(new Set(urls).size, urls.length);
});

test('gallerySelector：剧照上限 24 张', async () => {
  const anchors = Array.from(
    { length: 30 },
    (_v, i) => `<a class="shot" href="/g/${i}"></a>`
  ).join('');
  const html = `<html><body>
    <a class="magnet" href="magnet:?xt=urn:btih:${HASH_B}&dn=cap">m</a>
    ${anchors}
  </body></html>`;
  const fetchImpl = makeFetch(async (url) => textResponse(url, html));

  const detail = await fetchWebRuleDetail(
    GALLERY_SOURCE,
    'https://example.org/detail/2',
    { fetchImpl }
  );
  assert.equal(detail.previews.length, 24);
});

test('runner.fetchItemDetail：配置 gallerySelector 时补全 previews 并与原条目合并去重', async () => {
  const fetchImpl = galleryFetch();
  const baseItem = {
    id: 'gal:1:1',
    sourceId: 'gal',
    sourceName: 'Gallery 站',
    sourceType: 'web_rule',
    title: 'Gallery Detail',
    magnets: [{ hash: HASH_A, uri: `magnet:?xt=urn:btih:${HASH_A}` }],
    previews: [],
    detailUrl: 'https://example.org/detail/1',
    needsDetail: false,
  };

  const detailed = await fetchItemDetail(GALLERY_SOURCE, baseItem, { fetchImpl });
  assert.equal(detailed.needsDetail, false);
  assert.equal(detailed.magnets.length, 1);
  assert.equal(detailed.previews.length, 5);
  assert.equal(detailed.previews[0].url, 'https://example.org/g/1');
  // 原条目不被修改
  assert.equal(baseItem.previews.length, 0);

  // 已有 previews：forceDetail 拉取后按 url 去重，保留原有 thumb
  const preset = Object.assign({}, baseItem, {
    previews: [{ url: 'https://example.org/g/1', thumb: 'keep-me' }],
  });
  const merged = await fetchItemDetail(GALLERY_SOURCE, preset, {
    fetchImpl,
    forceDetail: true,
  });
  assert.equal(merged.previews.length, 5);
  assert.equal(merged.previews[0].thumb, 'keep-me');
});

/* ------------------------------------------------------------------ */
/* 详情页演员 / 高清封面 / 简介                                         */
/* ------------------------------------------------------------------ */

const ACTOR_NAMES = [
  'Alice',
  'Bob',
  'Carol',
  'Dave',
  'Eve',
  'Frank',
  'Grace',
  'Heidi',
  'Ivan',
  'Judy',
  'Mallory',
  'Nia',
  'Oscar',
  'Peggy',
];

const ACTOR_SOURCE = {
  id: 'actor',
  name: 'Actor 站',
  type: 'web_rule',
  searchUrl: 'https://example.org/list?q={q}',
  list: { item: '.row', title: '.title', detailUrl: 'a@href', cover: 'img@src' },
  detail: {
    magnetSelector: ['a.magnet@href'],
    actorsSelector: ['.actors .actor', '.fallback-actor'],
    coverSelector: ['img.big-cover@data-original||src', 'meta[name="og:image"]@content'],
    descSelector: ['.desc', 'meta[name="description"]@content'],
  },
};

function actorDetailHtml(extra = '') {
  const links = ACTOR_NAMES.map(
    (name) => `<a class="actor" href="/actor/${name}"> ${name} </a>`
  ).join('');
  return `<html><body>
    <h1>SSIS-009 Actor Detail</h1>
    <a class="magnet" href="magnet:?xt=urn:btih:${HASH_A}&dn=Actor">m</a>
    <div class="actors">
      ${links}
      <a class="actor" href="/actor/Alice">Alice</a>
      <span class="actor">暂无</span>
      <span class="actor">未知</span>
    </div>
    <img class="big-cover" data-original="javascript:void(0)" src="/covers/big.jpg">
    <div class="desc">  A <b>long</b>
      description  </div>
    ${extra}
  </body></html>`;
}

test('normalizeSource：detail 支持 actorsSelector / coverSelector / descSelector（字符串或数组）', () => {
  const src = normalizeSource(ACTOR_SOURCE);
  assert.deepEqual(src.detail.actorsSelector, ['.actors .actor', '.fallback-actor']);
  assert.deepEqual(src.detail.coverSelector, [
    'img.big-cover@data-original||src',
    'meta[name="og:image"]@content',
  ]);
  assert.deepEqual(src.detail.descSelector, [
    '.desc',
    'meta[name="description"]@content',
  ]);

  // 单个字符串也归一化为数组。
  const single = normalizeSource(
    Object.assign({}, ACTOR_SOURCE, {
      detail: {
        magnetSelector: ['a.magnet@href'],
        actorsSelector: ' .actors .actor ',
        coverSelector: 'img.big-cover@src',
        descSelector: '.desc',
      },
    })
  );
  assert.deepEqual(single.detail.actorsSelector, ['.actors .actor']);
  assert.deepEqual(single.detail.coverSelector, ['img.big-cover@src']);
  assert.deepEqual(single.detail.descSelector, ['.desc']);
});

test('fetchWebRuleDetail：演员去重/过滤/上限 12、高清封面回退、简介文本', async () => {
  const fetchImpl = makeFetch(async (url) => textResponse(url, actorDetailHtml()));
  const detail = await fetchWebRuleDetail(ACTOR_SOURCE, 'https://example.org/detail/9', {
    fetchImpl,
  });

  assert.deepEqual(detail.actors, ACTOR_NAMES.slice(0, 12));
  assert.equal(detail.cover, 'https://example.org/covers/big.jpg');
  assert.equal(detail.meta, 'A long description');
});

test('fetchWebRuleDetail：封面优先 selectors 顺序，非法地址跳过', async () => {
  const html = `<html><body>
    <meta name="og:image" content="https://cdn.example.org/og.jpg">
    <div class="desc">fallback desc</div>
  </body></html>`;
  const fetchImpl = makeFetch(async (url) => textResponse(url, html));
  const detail = await fetchWebRuleDetail(ACTOR_SOURCE, 'https://example.org/detail/10', {
    fetchImpl,
  });

  assert.equal(detail.actors.length, 0);
  assert.equal(detail.cover, 'https://cdn.example.org/og.jpg');
  assert.equal(detail.meta, 'fallback desc');
});

test('runner.fetchItemDetail：actorsSelector 触发补全并合并 actors / cover / meta', async () => {
  let requests = 0;
  const fetchImpl = makeFetch(async (url) => {
    requests += 1;
    return textResponse(url, actorDetailHtml());
  });

  const baseItem = {
    id: 'actor:1:1',
    sourceId: 'actor',
    sourceName: 'Actor 站',
    sourceType: 'web_rule',
    title: 'SSIS-009 Actor Detail',
    magnets: [{ hash: HASH_A, uri: `magnet:?xt=urn:btih:${HASH_A}` }],
    actors: [],
    cover: 'https://example.org/covers/small.jpg',
    meta: 'short',
    detailUrl: 'https://example.org/detail/9',
    needsDetail: false,
  };

  const detailed = await fetchItemDetail(ACTOR_SOURCE, baseItem, { fetchImpl });

  // 已有磁力但演员为空触发详情抓取。
  assert.equal(requests, 1);
  assert.equal(detailed.needsDetail, false);
  assert.deepEqual(detailed.actors, ACTOR_NAMES.slice(0, 12));
  // 高清封面优先覆盖原封面。
  assert.equal(detailed.cover, 'https://example.org/covers/big.jpg');
  // 更长的简介覆盖原 meta。
  assert.equal(detailed.meta, 'A long description');
  // 原条目不被修改。
  assert.deepEqual(baseItem.actors, []);
  assert.equal(baseItem.cover, 'https://example.org/covers/small.jpg');
  assert.equal(baseItem.meta, 'short');

  // 已有演员时按名称去重合并，保留原有顺序与已有演员。
  const preset = Object.assign({}, baseItem, {
    actors: ['Zoe', 'Alice'],
    meta: 'a much much longer existing description',
  });
  const merged = await fetchItemDetail(ACTOR_SOURCE, preset, {
    fetchImpl,
    forceDetail: true,
  });
  assert.equal(merged.actors[0], 'Zoe');
  assert.equal(merged.actors[1], 'Alice');
  assert.equal(merged.actors.filter((name) => name === 'Alice').length, 1);
  assert.equal(merged.actors.length, 13);
  // 详情 meta 更短时保留原 meta。
  assert.equal(merged.meta, 'a much much longer existing description');

  // 演员已存在且无其它缺失时不再请求。
  const noFetch = async () => {
    throw new Error('不应再发起请求');
  };
  const again = await fetchItemDetail(ACTOR_SOURCE, detailed, { fetchImpl: noFetch });
  assert.equal(again.actors.length, 12);
  assert.equal(again.needsDetail, false);
});

test('makeItem：列表条目的 actors 默认空数组', async () => {
  const fetchImpl = makeFetch(async (url) => webFetch(url));
  const items = await searchWebRule(WEB_SOURCE, 'test', { fetchImpl });
  assert.deepEqual(items[0].actors, []);
});

/* ------------------------------------------------------------------ */
/* discover 推荐 / 发现榜单                                             */
/* ------------------------------------------------------------------ */

const DISCOVER_SOURCE = {
  id: 'disc',
  name: 'Discover 站',
  type: 'web_rule',
  searchUrl: 'https://example.org/search?q={q}',
  list: {
    item: '.row',
    title: '.title',
    detailUrl: 'a@href',
  },
  detail: { magnetSelector: ['a.magnet@href'] },
  discover: [
    { id: 'hot', label: '热门', url: 'https://example.org/discover/hot' },
    {
      id: 'new',
      label: '最新',
      url: 'https://example.org/discover/new?page={page}',
      list: { item: '.card', title: '.card-title', detailUrl: 'a@href' },
    },
  ],
};

const HOT_HTML = `<html><body>
  <div class="row"><a href="/hot/1">d</a><div class="title">Hot A</div></div>
  <div class="row"><a href="/hot/2">d</a><div class="title">Hot B</div></div>
</body></html>`;

function newFeedHtml(count) {
  return `<html><body>${Array.from(
    { length: count },
    (_v, i) =>
      `<div class="card"><a href="/new/${i}">d</a><div class="card-title">New ${i}</div></div>`
  ).join('')}</body></html>`;
}

function discoverFetch() {
  return makeFetch(async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/discover/hot') return textResponse(url, HOT_HTML);
    if (parsed.pathname === '/discover/new') return textResponse(url, newFeedHtml(10));
    return textResponse(url, 'not found', 404);
  });
}

test('adapters.normalizeSource：discover 归一化、list 继承与非法 url 过滤', () => {
  const src = normalizeSource(DISCOVER_SOURCE);
  assert.equal(src.discover.length, 2);

  const hot = src.discover.find((feed) => feed.id === 'hot');
  const fresh = src.discover.find((feed) => feed.id === 'new');
  assert.equal(hot.list, null);
  assert.equal(hot.url, 'https://example.org/discover/hot');
  assert.equal(fresh.list.item, '.card');
  assert.equal(fresh.url, 'https://example.org/discover/new?page={page}');

  const filtered = normalizeSource(
    Object.assign({}, DISCOVER_SOURCE, {
      discover: [
        { id: 'bad', label: '坏', url: 'ftp://bad.example/x' },
        { id: 'ok', label: '好', url: 'https://example.org/ok' },
      ],
    })
  );
  assert.equal(filtered.discover.length, 1);
  assert.equal(filtered.discover[0].id, 'ok');
});

test('runner.listDiscoverFeeds：仅收集启用 web_rule 源的榜单', () => {
  const feeds = listDiscoverFeeds([
    DISCOVER_SOURCE,
    {
      id: 'off',
      name: '停用源',
      type: 'web_rule',
      enabled: false,
      searchUrl: 'https://example.org/s?q={q}',
      list: { item: '.i' },
      discover: [{ id: 'x', label: 'X', url: 'https://example.org/x' }],
    },
    { id: 'rss', name: 'RSS', type: 'rss', url: 'https://example.org/rss' },
    // 缺 searchUrl 的坏配置应被 normalizeSource 容错跳过
    { id: 'broken', type: 'web_rule', discover: [{ id: 'y', label: 'Y', url: 'https://example.org/y' }] },
  ]);

  assert.equal(feeds.length, 2);
  assert.deepEqual(feeds[0], {
    sourceId: 'disc',
    sourceName: 'Discover 站',
    id: 'hot',
    label: '热门',
    hasPaging: false,
  });
  assert.equal(feeds[1].id, 'new');
  assert.equal(feeds[1].hasPaging, true);
});

test('adapters.fetchDiscoverFeed：按 feed.list 解析，缺省继承源 list', async () => {
  const hotItems = await fetchDiscoverFeed(DISCOVER_SOURCE, 'hot', {
    fetchImpl: discoverFetch(),
  });
  assert.equal(hotItems.length, 2);
  assert.equal(hotItems[0].title, 'Hot A');
  assert.equal(hotItems[0].detailUrl, 'https://example.org/hot/1');

  const newItems = await fetchDiscoverFeed(DISCOVER_SOURCE, 'new', {
    fetchImpl: discoverFetch(),
  });
  assert.equal(newItems.length, 10);
  assert.equal(newItems[0].title, 'New 0');

  await assert.rejects(
    () => fetchDiscoverFeed(DISCOVER_SOURCE, 'missing', { fetchImpl: discoverFetch() }),
    /推荐榜单/
  );
});

test('runner.fetchDiscover：正常拉取条目并按 {page} 与数量判断 hasMore', async () => {
  const hot = await fetchDiscover(
    [DISCOVER_SOURCE],
    { sourceId: 'disc', feedId: 'hot' },
    { fetchImpl: discoverFetch() }
  );
  assert.equal(hot.sourceId, 'disc');
  assert.equal(hot.feedId, 'hot');
  assert.equal(hot.items.length, 2);
  assert.equal(hot.items[0].detailUrl, 'https://example.org/hot/1');
  assert.equal(hot.hasMore, false);

  const fresh = await fetchDiscover(
    [DISCOVER_SOURCE],
    { sourceId: 'disc', feedId: 'new', page: 1, maxPages: 1 },
    { fetchImpl: discoverFetch() }
  );
  assert.equal(fresh.items.length, 10);
  assert.equal(fresh.hasMore, true);

  await assert.rejects(
    () => fetchDiscover([DISCOVER_SOURCE], { sourceId: 'nope', feedId: 'hot' }, { fetchImpl: discoverFetch() }),
    /数据源/
  );
});

/* ------------------------------------------------------------------ */
/* discover 多页抓取                                                    */
/* ------------------------------------------------------------------ */

const PAGED_DISCOVER_SOURCE = {
  id: 'discp',
  name: 'Discover 分页站',
  type: 'web_rule',
  searchUrl: 'https://example.org/search?q={q}',
  list: { item: '.row', title: '.title', detailUrl: 'a@href' },
  discover: [
    {
      id: 'feed',
      label: '分页榜单',
      url: 'https://example.org/discover/feed?page={page}',
    },
  ],
};

function pagedFeedHtml(page, count) {
  return `<html><body>${Array.from(
    { length: count },
    (_v, i) =>
      `<div class="row"><a href="/feed/${page}-${i}">d</a><div class="title">Feed ${page}-${i}</div></div>`
  ).join('')}</body></html>`;
}

test('fetchDiscoverFeed：maxPages 多页抓取并跨页去重', async () => {
  const calls = [];
  const pages = {
    1: 2,
    2: 1,
    3: 2,
  };
  const fetchImpl = makeFetch(async (url) => {
    calls.push(url);
    const page = Number(new URL(url).searchParams.get('page'));
    return textResponse(url, pages[page] ? pagedFeedHtml(page, pages[page]) : pagedFeedHtml(page, 0));
  });

  const items = await fetchDiscoverFeed(PAGED_DISCOVER_SOURCE, 'feed', {
    fetchImpl,
    maxPages: 3,
  });

  assert.equal(calls.length, 3);
  assert.equal(items.length, 5);
  assert.deepEqual(
    items.map((item) => item.detailUrl),
    [
      'https://example.org/feed/1-0',
      'https://example.org/feed/1-1',
      'https://example.org/feed/2-0',
      'https://example.org/feed/3-0',
      'https://example.org/feed/3-1',
    ]
  );
  assert.deepEqual(
    items.map((item) => item.id),
    ['discp:1:1', 'discp:1:2', 'discp:2:1', 'discp:3:1', 'discp:3:2']
  );
});

test('fetchDiscoverFeed：maxPages 上限 5，空页 / 整页重复提前停止', async () => {
  // 超过 5 也只抓 5 页。
  const cappedCalls = [];
  const cappedFetch = makeFetch(async (url) => {
    cappedCalls.push(url);
    const page = new URL(url).searchParams.get('page');
    return textResponse(url, pagedFeedHtml(page, 1));
  });
  const capped = await fetchDiscoverFeed(PAGED_DISCOVER_SOURCE, 'feed', {
    fetchImpl: cappedFetch,
    maxPages: 9,
  });
  assert.equal(cappedCalls.length, 5);
  assert.equal(capped.length, 5);

  // 第 2 页为空时提前停止。
  const emptyCalls = [];
  const emptyFetch = makeFetch(async (url) => {
    emptyCalls.push(url);
    const page = new URL(url).searchParams.get('page');
    return textResponse(url, page === '2' ? pagedFeedHtml(page, 0) : pagedFeedHtml(page, 1));
  });
  const empty = await fetchDiscoverFeed(PAGED_DISCOVER_SOURCE, 'feed', {
    fetchImpl: emptyFetch,
    maxPages: 5,
  });
  assert.equal(emptyCalls.length, 2);
  assert.equal(empty.length, 1);

  // 站点忽略 page 参数、整页重复时提前停止。
  const repeatCalls = [];
  const repeatHtml = pagedFeedHtml(1, 1);
  const repeatFetch = makeFetch(async (url) => {
    repeatCalls.push(url);
    return textResponse(url, repeatHtml);
  });
  const repeated = await fetchDiscoverFeed(PAGED_DISCOVER_SOURCE, 'feed', {
    fetchImpl: repeatFetch,
    maxPages: 5,
  });
  assert.equal(repeatCalls.length, 2);
  assert.equal(repeated.length, 1);
});

test('fetchDiscoverFeed：url 无 {page} 时只抓一页；runner.fetchDiscover 透传 page/maxPages', async () => {
  let calls = 0;
  const noPagingFetch = makeFetch(async (url) => {
    calls += 1;
    return textResponse(url, pagedFeedHtml(1, 2));
  });
  const source = Object.assign({}, PAGED_DISCOVER_SOURCE, {
    discover: [
      { id: 'feed', label: '无分页', url: 'https://example.org/discover/feed' },
    ],
  });
  const items = await fetchDiscoverFeed(source, 'feed', {
    fetchImpl: noPagingFetch,
    maxPages: 5,
  });
  assert.equal(calls, 1);
  assert.equal(items.length, 2);

  const seen = [];
  const fetchImpl = makeFetch(async (url) => {
    seen.push(url);
    const page = new URL(url).searchParams.get('page');
    return textResponse(url, pagedFeedHtml(page, 1));
  });
  const result = await fetchDiscover(
    [PAGED_DISCOVER_SOURCE],
    { sourceId: 'discp', feedId: 'feed', page: 2, maxPages: 2 },
    { fetchImpl }
  );
  assert.deepEqual(
    seen.map((url) => new URL(url).searchParams.get('page')),
    ['2', '3']
  );
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].id, 'discp:2:1');
  assert.equal(result.hasMore, false);
});

/* ------------------------------------------------------------------ */
/* 动态镜像记忆                                                         */
/* ------------------------------------------------------------------ */

test('adapters.fetchWithMirrors：镜像成功后记忆，下次优先命中且 skipPreferred 可绕过', async () => {
  const firstCalls = [];
  const firstFetch = makeFetch(async (url) => {
    firstCalls.push(url);
    if (url.startsWith('https://example.org')) return textResponse(url, 'down', 503);
    return textResponse(url, 'ok', 200);
  });

  const first = await fetchWithMirrors(
    'https://example.org/a?x=1',
    ['https://mirror1.example.org'],
    { fetchImpl: firstFetch }
  );
  assert.equal(first.ok, true);
  assert.equal(first.url, 'https://mirror1.example.org/a?x=1');
  assert.deepEqual(firstCalls, [
    'https://example.org/a?x=1',
    'https://mirror1.example.org/a?x=1',
  ]);

  // 记忆生效后，候选顺序把健康镜像提到主站之前。
  assert.deepEqual(
    buildMirrorUrls('https://example.org/a?x=1', ['https://mirror1.example.org']),
    ['https://mirror1.example.org/a?x=1', 'https://example.org/a?x=1']
  );
  assert.deepEqual(
    buildMirrorUrls('https://example.org/a?x=1', ['https://mirror1.example.org'], {
      skipPreferred: true,
    }),
    ['https://example.org/a?x=1', 'https://mirror1.example.org/a?x=1']
  );

  // 第二次请求直接命中镜像，不再等待主站失败。
  const secondCalls = [];
  const secondFetch = makeFetch(async (url) => {
    secondCalls.push(url);
    return textResponse(url, 'ok', 200);
  });
  const second = await fetchWithMirrors(
    'https://example.org/a?x=1',
    ['https://mirror1.example.org'],
    { fetchImpl: secondFetch }
  );
  assert.equal(second.ok, true);
  assert.deepEqual(secondCalls, ['https://mirror1.example.org/a?x=1']);

  // skipPreferred 时按原顺序从主站开始。
  const skipCalls = [];
  const skipFetch = makeFetch(async (url) => {
    skipCalls.push(url);
    return textResponse(url, 'ok', 200);
  });
  const skipped = await fetchWithMirrors(
    'https://example.org/a?x=1',
    ['https://mirror1.example.org'],
    { fetchImpl: skipFetch, skipPreferred: true }
  );
  assert.equal(skipped.ok, true);
  assert.deepEqual(skipCalls, ['https://example.org/a?x=1']);
});

test('adapters.fetchWithMirrors：记忆镜像失效后回退主站并清除记忆', async () => {
  const mirrorOnly = makeFetch(async (url) => {
    if (url.startsWith('https://example.org')) return textResponse(url, 'down', 502);
    return textResponse(url, 'ok', 200);
  });
  await fetchWithMirrors('https://example.org/a', ['https://mirror1.example.org'], {
    fetchImpl: mirrorOnly,
  });
  assert.equal(
    buildMirrorUrls('https://example.org/a', ['https://mirror1.example.org'])[0],
    'https://mirror1.example.org/a'
  );

  // 记忆镜像失效：按顺序回退主站，主站成功即清除记忆。
  const recoveredCalls = [];
  const recovered = makeFetch(async (url) => {
    recoveredCalls.push(url);
    if (url.startsWith('https://mirror1.example.org')) throw new Error('mirror down');
    return textResponse(url, 'ok', 200);
  });
  const res = await fetchWithMirrors(
    'https://example.org/a',
    ['https://mirror1.example.org'],
    { fetchImpl: recovered }
  );
  assert.equal(res.ok, true);
  assert.equal(res.url, 'https://example.org/a');
  assert.deepEqual(recoveredCalls, [
    'https://mirror1.example.org/a',
    'https://example.org/a',
  ]);
  assert.deepEqual(
    buildMirrorUrls('https://example.org/a', ['https://mirror1.example.org']),
    ['https://example.org/a', 'https://mirror1.example.org/a']
  );
});

/* ------------------------------------------------------------------ */
/* 新镜像自动发现                                                       */
/* ------------------------------------------------------------------ */

const DISCOVERY_SOURCE = {
  id: 'mirrordisc',
  name: '镜像发现站',
  type: 'web_rule',
  searchUrl: 'https://example.org/search?q={q}',
  mirrors: ['https://mirror1.example.org'],
  mirrorLinkSelector: ['.mirror-links a@href', '.alt-links a'],
  mirrorPattern: 'mirror\\d\\.example\\.(?:org|net)',
  list: { item: '.row', title: '.title', detailUrl: 'a@href' },
};

const DISCOVERY_HTML = `<html><body>
  <div class="mirror-links">
    <a href="https://mirror2.example.org/">镜像二</a>
    <a href="https://mirror1.example.org/">已知镜像</a>
    <a href="https://example.org/">主站</a>
    <a href="https://other.test/">无关站点</a>
    <a href="ftp://mirror5.example.org/">ftp</a>
  </div>
  <div class="alt-links">
    <a href="https://cdn.example.net/"><span>mirror3.example.org</span></a>
  </div>
  <div class="row">
    <a href="/post/1">详情</a>
    <div class="title">Discovered A</div>
  </div>
</body></html>`;

test('adapters.normalizeSource：mirrorLinkSelector / mirrorPattern 归一化与非法正则报错', () => {
  const src = normalizeSource(DISCOVERY_SOURCE);
  assert.deepEqual(src.mirrorLinkSelector, ['.mirror-links a@href', '.alt-links a']);
  assert.equal(src.mirrorPattern, 'mirror\\d\\.example\\.(?:org|net)');

  const single = normalizeSource(
    Object.assign({}, DISCOVERY_SOURCE, { mirrorLinkSelector: ' .mirrors a@href ' })
  );
  assert.deepEqual(single.mirrorLinkSelector, ['.mirrors a@href']);

  assert.throws(
    () => normalizeSource(Object.assign({}, DISCOVERY_SOURCE, { mirrorPattern: '(' })),
    /mirrorPattern/
  );
});

test('adapters.extractDiscoveredMirrors：按 pattern 过滤、排除主站与已有镜像、文本命中', () => {
  const src = normalizeSource(DISCOVERY_SOURCE);
  const mirrors = extractDiscoveredMirrors(
    DISCOVERY_HTML,
    'https://example.org/search?q=x',
    src
  );
  assert.deepEqual(mirrors, ['https://mirror2.example.org', 'https://cdn.example.net']);

  // 未配置选择器时返回空数组。
  assert.deepEqual(
    extractDiscoveredMirrors(DISCOVERY_HTML, 'https://example.org/search?q=x', {
      searchUrl: 'https://example.org/search?q=x',
      mirrors: [],
    }),
    []
  );
});

test('searchWebRule：页面发现新镜像后通过 onDiscoveredMirrors 通知上层', async () => {
  const notifications = [];
  const fetchImpl = makeFetch(async (url) => textResponse(url, DISCOVERY_HTML));

  const items = await searchWebRule(DISCOVERY_SOURCE, 'q', {
    fetchImpl,
    onDiscoveredMirrors: (sourceId, mirrors) => {
      notifications.push({ sourceId, mirrors });
    },
  });

  assert.equal(items.length, 1);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].sourceId, 'mirrordisc');
  assert.deepEqual(notifications[0].mirrors, [
    'https://mirror2.example.org',
    'https://cdn.example.net',
  ]);
});

/* ------------------------------------------------------------------ */
/* 多关键词聚合榜单                                                     */
/* ------------------------------------------------------------------ */

const QUERY_DISCOVER_SOURCE = {
  id: 'qdisc',
  name: '多关键词榜单站',
  type: 'web_rule',
  searchUrl: 'https://example.org/search?q={q}&page={page}',
  list: {
    item: '.row',
    title: '.title',
    detailUrl: 'a@href',
    date: 'time@datetime',
  },
  discover: [
    { id: 'stars', label: '名人新作', queries: ['Alice', 'Bob', 'Carol'], perQuery: 2 },
    {
      id: 'latest',
      label: '最新单条',
      url: 'https://example.org/latest',
      queries: ['Dana'],
      perQuery: 1,
    },
  ],
};

const QUERY_ROWS = {
  Alice: [
    { href: '/post/a1', title: 'Alice 新作 1', date: '2026-01-03' },
    { href: '/post/a2', title: 'Alice 新作 2', date: '2026-01-02' },
    { href: '/post/a3', title: 'Alice 新作 3', date: '2026-01-01' },
    { href: '/post/a4', title: 'Alice 新作 4', date: '2025-12-31' },
  ],
  Bob: [
    { href: '/post/b1', title: 'Bob 新作 1', date: '2026-01-05' },
    { href: '/post/a1', title: 'Alice 新作 1', date: '2026-01-03' },
    { href: '/post/b2', title: 'Bob 新作 2', date: '2026-01-04' },
  ],
  Dana: [
    { href: '/post/d1', title: 'Dana 新作 1', date: '2026-02-02' },
    { href: '/post/d2', title: 'Dana 新作 2', date: '2026-02-01' },
  ],
};

function queryRowsHtml(rows) {
  return `<html><body>${rows
    .map(
      (row) => `<div class="row">
        <a href="${row.href}">详情</a>
        <div class="title">${row.title}</div>
        <time datetime="${row.date}"></time>
      </div>`
    )
    .join('')}</body></html>`;
}

function queryDiscoverFetch(state) {
  return makeFetch(async (url) => {
    const parsed = new URL(url);
    if (state) state.calls.push(url);
    if (parsed.pathname === '/latest') {
      if (state) state.activeLatest += 1;
      return textResponse(url, queryRowsHtml(QUERY_ROWS.Dana));
    }
    const query = parsed.searchParams.get('q');
    if (query === 'Carol') throw new Error('network down');
    return textResponse(url, queryRowsHtml(QUERY_ROWS[query] || []));
  });
}

test('fetchDiscoverFeed：queries 并发聚合、perQuery 截取、actors 补全、去重与日期倒序', async () => {
  const state = { calls: [], activeLatest: 0 };
  const items = await fetchDiscoverFeed(QUERY_DISCOVER_SOURCE, 'stars', {
    fetchImpl: queryDiscoverFetch(state),
  });

  // 三个关键词各请求一次首页。
  assert.equal(state.calls.length, 3);
  assert.deepEqual(
    state.calls
      .map((url) => `${new URL(url).searchParams.get('q')}@${new URL(url).searchParams.get('page')}`)
      .sort(),
    ['Alice@1', 'Bob@1', 'Carol@1']
  );

  // Bob 的第二条与 Alice 重复，跨关键词去重后只剩 3 条；日期倒序。
  assert.deepEqual(
    items.map((item) => item.detailUrl),
    ['https://example.org/post/b1', 'https://example.org/post/a1', 'https://example.org/post/a2']
  );
  assert.deepEqual(
    items.map((item) => item.date),
    ['2026-01-05', '2026-01-03', '2026-01-02']
  );

  // actors 为空时自动填入关键词。
  assert.deepEqual(items[0].actors, ['Bob']);
  assert.deepEqual(items[1].actors, ['Alice']);
  assert.deepEqual(items[2].actors, ['Alice']);

  // 每关键词最多 perQuery 条：Alice 的 a3 / a4 不出现。
  assert.ok(!items.some((item) => item.detailUrl.endsWith('/a3')));
  assert.ok(!items.some((item) => item.detailUrl.endsWith('/a4')));
  // id 带上关键词序号，跨关键词唯一。
  assert.deepEqual(items.map((item) => item.id), ['qdisc:q2:1', 'qdisc:q1:1', 'qdisc:q1:2']);
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);

  // 多关键词精选一屏：不分页。
  assert.equal(items.hasPaging, false);
});

test('fetchDiscoverFeed：queries 使用自定义 url 且 perQuery 默认/上限生效', async () => {
  const state = { calls: [], activeLatest: 0 };
  const items = await fetchDiscoverFeed(QUERY_DISCOVER_SOURCE, 'latest', {
    fetchImpl: queryDiscoverFetch(state),
  });
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0], 'https://example.org/latest');
  assert.equal(items.length, 1);
  assert.equal(items[0].detailUrl, 'https://example.org/post/d1');
  assert.deepEqual(items[0].actors, ['Dana']);
});

test('fetchDiscoverFeed：全部关键词失败时按空数组返回，不抛错', async () => {
  const failing = makeFetch(async () => {
    throw new Error('network down');
  });
  const items = await fetchDiscoverFeed(QUERY_DISCOVER_SOURCE, 'stars', {
    fetchImpl: failing,
  });
  assert.deepEqual(items, []);
  assert.equal(items.hasPaging, false);
});

test('adapters.normalizeSource：discover.queries 去重裁剪、perQuery 约束与 url 继承', () => {
  const src = normalizeSource({
    id: 'q',
    type: 'web_rule',
    searchUrl: 'https://example.org/search?q={q}&page={page}',
    list: { item: '.row' },
    discover: [
      { id: 'a', label: 'A', queries: [' Alice ', 'Alice', '', 'Bob'], perQuery: 9 },
      { id: 'b', label: 'B', url: 'https://example.org/hot' },
      {
        id: 'c',
        label: 'C',
        queries: Array.from({ length: 40 }, (_v, i) => `k${i}`),
        perQuery: 0,
      },
    ],
  });

  const a = src.discover.find((feed) => feed.id === 'a');
  assert.deepEqual(a.queries, ['Alice', 'Bob']);
  assert.equal(a.perQuery, 5);
  assert.equal(a.url, 'https://example.org/search?q={q}&page={page}');

  const b = src.discover.find((feed) => feed.id === 'b');
  assert.deepEqual(b.queries, []);
  assert.equal(b.perQuery, 1);

  const c = src.discover.find((feed) => feed.id === 'c');
  assert.equal(c.queries.length, 30);
  assert.equal(c.perQuery, 1);
});

test('runner.listDiscoverFeeds / fetchDiscover：多关键词榜单 hasPaging 与 hasMore 固定为 false', async () => {
  const feeds = listDiscoverFeeds([QUERY_DISCOVER_SOURCE]);
  assert.equal(feeds.length, 2);
  assert.equal(feeds[0].id, 'stars');
  assert.equal(feeds[0].hasPaging, false);
  assert.equal(feeds[1].id, 'latest');
  assert.equal(feeds[1].hasPaging, false);

  const state = { calls: [], activeLatest: 0 };
  const result = await fetchDiscover(
    [QUERY_DISCOVER_SOURCE],
    { sourceId: 'qdisc', feedId: 'stars' },
    { fetchImpl: queryDiscoverFetch(state) }
  );
  assert.equal(result.hasMore, false);
  assert.equal(result.items.length, 3);
  assert.equal(result.items[0].detailUrl, 'https://example.org/post/b1');
});

test('runner.searchSources：onDiscoveredMirrors 透传到 adapters', async () => {
  const notifications = [];
  const fetchImpl = makeFetch(async (url) => textResponse(url, DISCOVERY_HTML));

  const result = await searchSources([DISCOVERY_SOURCE], 'q', {
    fetchImpl,
    onDiscoveredMirrors: (sourceId, mirrors) => notifications.push({ sourceId, mirrors }),
  });

  assert.equal(result.sourceReports[0].ok, true);
  assert.equal(notifications.length, 1);
  assert.deepEqual(notifications[0], {
    sourceId: 'mirrordisc',
    mirrors: ['https://mirror2.example.org', 'https://cdn.example.net'],
  });
});

/* ------------------------------------------------------------------ */
/* discover 榜单精选：excludeTitlePattern / maxActors / pickMode weekly  */
/* ------------------------------------------------------------------ */

const FILTER_DISCOVER_SOURCE = {
  id: 'filt',
  name: 'Filter 站',
  type: 'web_rule',
  searchUrl: 'https://example.org/search?q={q}',
  list: { item: '.row', title: '.title', detailUrl: 'a@href', meta: '.meta' },
  discover: [
    {
      id: 'pick',
      label: '过滤合集',
      queries: ['Alice'],
      perQuery: 3,
      excludeTitlePattern: 'best|总集|精选',
    },
  ],
};

const FILTER_HTML = `<html><body>
  <div class="row"><a href="/post/f1">d</a><div class="title">Alice BEST Collection</div></div>
  <div class="row"><a href="/post/f2">d</a><div class="title">Alice 总集 精选</div></div>
  <div class="row"><a href="/post/f3">d</a><div class="title">Alice New Work</div><div class="meta">精选合集</div></div>
  <div class="row"><a href="/post/f4">d</a><div class="title">Alice Another</div></div>
</body></html>`;

test('fetchDiscoverFeed：excludeTitlePattern 过滤含 BEST / 总集 / 精选 的条目', async () => {
  const fetchImpl = makeFetch(async (url) => textResponse(url, FILTER_HTML));
  const items = await fetchDiscoverFeed(FILTER_DISCOVER_SOURCE, 'pick', {
    fetchImpl,
  });

  // BEST（大小写不敏感）、总集，以及 meta 命中精选的条目均被过滤。
  assert.deepEqual(
    items.map((item) => item.detailUrl),
    ['https://example.org/post/f4']
  );
  assert.equal(items[0].title, 'Alice Another');

  // 归一化保留过滤正则与默认 pickMode / maxActors。
  const src = normalizeSource(FILTER_DISCOVER_SOURCE);
  const feed = src.discover.find((entry) => entry.id === 'pick');
  assert.equal(feed.excludeTitlePattern, 'best|总集|精选');
  assert.equal(feed.maxActors, 0);
  assert.equal(feed.pickMode, 'latest');
});

const MAX_ACTORS_SOURCE = {
  id: 'mx',
  name: 'MaxActor 站',
  type: 'web_rule',
  searchUrl: 'https://example.org/search?q={q}',
  list: {
    item: '.row',
    title: '.title',
    detailUrl: 'a@href',
    cover: 'img@src',
    date: 'time@datetime',
  },
  detail: {
    magnetSelector: ['a.magnet@href'],
    actorsSelector: ['.actors .actor'],
    gallerySelector: ['a.shot@href'],
    coverSelector: ['img.big-cover@src'],
    descSelector: ['.desc'],
    size: '.detail-size',
    date: 'time@datetime',
  },
  discover: [
    {
      id: 'solo',
      label: '单人新作',
      queries: ['Alice'],
      perQuery: 2,
      maxActors: 1,
    },
  ],
};

const MAX_ACTORS_LIST_HTML = `<html><body>
  <div class="row"><a href="/post/m1">d</a><div class="title">Alice Collection A</div><img src="/covers/m1.jpg"><time datetime="2026-03-01"></time></div>
  <div class="row"><a href="/post/m2">d</a><div class="title">Alice New Work</div><img src="/covers/m2.jpg"><time datetime="2026-03-05"></time></div>
  <div class="row"><a href="/post/m3">d</a><div class="title">Alice Duo Work</div><img src="/covers/m3.jpg"><time datetime="2026-03-04"></time></div>
  <div class="row"><a href="/post/m4">d</a><div class="title">Alice Solo Two</div><img src="/covers/m4.jpg"><time datetime="2026-03-03"></time></div>
  <div class="row"><a href="/post/m5">d</a><div class="title">Alice Solo Three</div><img src="/covers/m5.jpg"><time datetime="2026-03-02"></time></div>
</body></html>`;

const MAX_ACTORS_DETAIL = {
  '/post/m1': { actors: ['Alice', 'Bob', 'Carol', 'Dave', 'Eve'], hash: HASH_A },
  '/post/m2': { actors: ['Alice'], hash: HASH_B },
  '/post/m3': { actors: ['Alice', 'Bob'], hash: HASH_C },
  '/post/m4': { actors: ['Alice'], hash: HASH_D1 },
  '/post/m5': { actors: ['Alice'], hash: HASH_T1 },
};

function maxActorsDetailHtml(path) {
  const info = MAX_ACTORS_DETAIL[path] || { actors: [], hash: HASH_T2 };
  const actors = info.actors
    .map((name) => `<span class="actor">${name}</span>`)
    .join('');
  return `<html><body>
    <h1>Solo Detail</h1>
    <div class="actors">${actors}</div>
    <a class="magnet" href="magnet:?xt=urn:btih:${info.hash}&dn=Solo">m</a>
    <a class="shot" href="/shot${path}.jpg"></a>
    <img class="big-cover" src="/covers${path}-big.jpg">
    <div class="desc">A much longer description for solo work</div>
    <div class="detail-size">4.5GB</div>
    <time datetime="2026-03-05"></time>
  </body></html>`;
}

test('fetchDiscoverFeed：maxActors 跳过多人合集、合并单人详情并提前停止', async () => {
  const detailCalls = [];
  const fetchImpl = makeFetch(async (url) => {
    const path = new URL(url).pathname;
    if (path === '/search') return textResponse(url, MAX_ACTORS_LIST_HTML);
    detailCalls.push(path);
    return textResponse(url, maxActorsDetailHtml(path));
  });

  const items = await fetchDiscoverFeed(MAX_ACTORS_SOURCE, 'solo', { fetchImpl });

  // m1 有 5 位演员、m3 有 2 位演员（均超过 maxActors=1）被剔除；
  // 集满 perQuery=2 后不再继续检查 m5，节省请求。
  assert.deepEqual(detailCalls, ['/post/m1', '/post/m2', '/post/m3', '/post/m4']);
  assert.deepEqual(
    items.map((item) => item.detailUrl),
    ['https://example.org/post/m2', 'https://example.org/post/m4']
  );

  const solo = items[0];
  assert.deepEqual(solo.actors, ['Alice']);
  assert.equal(solo.needsDetail, false);
  // 详情页磁力 / 剧照 / 演员 / 高清封面 / 简介 / 体积已合并进条目。
  assert.equal(solo.magnets.length, 1);
  assert.equal(solo.magnets[0].hash, HASH_B);
  assert.equal(solo.previews.length, 1);
  assert.equal(solo.previews[0].url, 'https://example.org/shot/post/m2.jpg');
  assert.equal(solo.cover, 'https://example.org/covers/post/m2-big.jpg');
  assert.equal(solo.size, '4.5GB');
  assert.equal(solo.meta, 'A much longer description for solo work');
});

const WEEKLY_SOURCE = {
  id: 'weekly',
  name: 'Weekly 站',
  type: 'web_rule',
  searchUrl: 'https://example.org/search?q={q}',
  list: { item: '.row', title: '.title', detailUrl: 'a@href' },
  discover: [
    {
      id: 'classic',
      label: '每周经典',
      queries: ['Alice'],
      perQuery: 1,
      pickMode: 'weekly',
    },
  ],
};

const WEEKLY_LIST_HTML = `<html><body>${Array.from(
  { length: 6 },
  (_v, i) =>
    `<div class="row"><a href="/post/w${i}">d</a><div class="title">Alice Classic ${i}</div></div>`
).join('')}</body></html>`;

test('fetchDiscoverFeed：pickMode weekly 按周种子轮换，同周结果稳定', async () => {
  const fetchImpl = makeFetch(async (url) => textResponse(url, WEEKLY_LIST_HTML));

  const week0a = await fetchDiscoverFeed(WEEKLY_SOURCE, 'classic', {
    fetchImpl,
    weekSeed: 0,
  });
  const week0b = await fetchDiscoverFeed(WEEKLY_SOURCE, 'classic', {
    fetchImpl,
    weekSeed: 0,
  });
  const week1 = await fetchDiscoverFeed(WEEKLY_SOURCE, 'classic', {
    fetchImpl,
    weekSeed: 1,
  });
  const week2 = await fetchDiscoverFeed(WEEKLY_SOURCE, 'classic', {
    fetchImpl,
    weekSeed: 2,
  });

  assert.equal(week0a.length, 1);
  assert.deepEqual(
    week0a.map((item) => item.detailUrl),
    ['https://example.org/post/w0']
  );
  // 同一周种子结果确定不变。
  assert.deepEqual(
    week0a.map((item) => item.detailUrl),
    week0b.map((item) => item.detailUrl)
  );
  // 不同周种子自动轮换到不同的代表作。
  assert.deepEqual(
    week1.map((item) => item.detailUrl),
    ['https://example.org/post/w1']
  );
  assert.deepEqual(
    week2.map((item) => item.detailUrl),
    ['https://example.org/post/w2']
  );
  // 未配置 actorsSelector 时，weekly 仍补全关键词作为演员。
  assert.deepEqual(week0a[0].actors, ['Alice']);
});

test('fetchWebRuleDetail：magnetSelector 仅抽到裸链接时，从整页上下文回填每条磁力的体积与标签', async () => {
  const hashA = '1'.repeat(40);
  const hashB = '2'.repeat(40);
  const detailHtml = `<html><body>
    <table>
      <tr><td><a href="magnet:?xt=urn:btih:${hashA}">磁力1</a></td><td>6.72 GB</td><td>HD 无码</td></tr>
      <tr><td><a href="magnet:?xt=urn:btih:${hashB}">磁力2</a></td><td>1.32 GB</td><td>1080P 中字</td></tr>
    </table>
  </body></html>`;
  const source = {
    id: 'size-enrich',
    name: 'Size Enrich',
    type: 'web_rule',
    searchUrl: 'https://example.org/search?q={q}',
    list: { item: '.row', title: '.title', detailUrl: 'a@href' },
    detail: { magnetSelector: 'a[href^="magnet:"]@href' },
  };
  const fetchImpl = makeFetch(async (url) => textResponse(url, detailHtml));
  const detail = await fetchWebRuleDetail(source, 'https://example.org/post/1', { fetchImpl });
  assert.equal(detail.magnets.length, 2);
  assert.equal(detail.magnets[0].size, '6.72GB');
  assert.equal(detail.magnets[1].size, '1.32GB');
  assert.ok(detail.magnets[1].tags.includes('1080P'));
  assert.ok(detail.magnets[1].tags.includes('中字'));
});
