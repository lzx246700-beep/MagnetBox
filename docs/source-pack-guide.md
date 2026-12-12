# MagnetBox 源规则包编写指南

本文档面向想为「磁力盒 MagnetBox」编写或维护 `.json` 源规则包的用户与开发者。所有字段说明均以 `src/engine/adapters.js` 中的 `validateSourcePack` / `normalizeSource` 实现为准。

> **合规提醒**：请只编写公开、合法、无害的数据源。MagnetBox 本体不内置任何站点地址，源规则包由使用者自行提供并承担相应责任。

---

## 1. 源规则包是什么

源规则包是一个 **UTF-8 无 BOM 的 `.json` 文件**，用来告诉 MagnetBox：

- 去哪个公开页面检索（`web_rule`）；
- 订阅哪些 Telegram 公开频道（`tme_web`）；
- 拉取哪些 RSS / Atom 订阅（`rss`）。

MagnetBox 支持三种源类型：

| 类型 | 用途 | 抓取对象 |
| --- | --- | --- |
| `web_rule` | 可配置的网页列表 + 详情页 | 普通 HTTP/HTTPS 网页 |
| `tme_web` | Telegram 频道网页预览 | `https://t.me/s/<频道名>` |
| `rss` | 通用订阅 | RSS 2.0 / Atom |

---

## 2. 顶层结构

```json
{
  "schemaVersion": 1,
  "name": "我的公开源包",
  "description": "可选说明文字",
  "sources": [
    { "id": "rss-1", "name": "示例 RSS", "type": "rss", "url": "https://example.com/feed.xml" }
  ]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `schemaVersion` | 是 | **必须严格等于数字 `1`**，否则校验失败 |
| `sources` | 是 | 数据源数组，至少一项 |
| `name` | 否 | 源包名称，便于识别与导出 |
| `description` | 否 | 源包说明，可为空 |

校验规则（`validateSourcePack`）：

1. 源包必须是 JSON 对象，不能是数组或 `null`；
2. `schemaVersion` 必须为 `1`；
3. `sources` 必须是数组；
4. 每个数据源都会经过 `normalizeSource` 规范化，任一项不合法都会整体报错，错误信息形如 `sources[2] 无效：...`；
5. 所有数据源的 `id` 必须唯一，重复会报 `sources[i] 的 id 重复`。

> JSON 不支持注释与尾随逗号，请勿写入 `//`、`/* */` 或最后一项后的逗号。

---

## 3. 所有源类型的通用字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 建议必填 | 数据源唯一标识；缺省时依次取 `name`、`type` |
| `name` | 建议必填 | 展示名称；缺省时取 `id` |
| `type` | 是 | 只能是 `web_rule`、`tme_web`、`rss`（不区分大小写，内部会转小写） |
| `enabled` | 否 | 是否启用。**只有显式写 `false` 才会停用**，缺省视为启用 |

> 注意：导入时引擎会按白名单重建数据源对象，除下列已定义字段外的自定义字段（例如 `note`）会被丢弃，但不会导致校验失败。

---

## 4. `web_rule`：网页规则源

### 4.1 完整示例

```json
{
  "id": "demo-open-mirror",
  "name": "开源镜像演示规则",
  "type": "web_rule",
  "enabled": false,
  "searchUrl": "https://linuxtracker.org/index.php?page=torrents&search={q}&pages={page}",
  "pageParam": "pages",
  "headers": {
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"
  },
  "encoding": "utf-8",
  "list": {
    "item": "table.lista tbody tr",
    "title": "a.torrent-name",
    "detailUrl": "a.torrent-name@href",
    "cover": "img.torrent-cover@data-src||src",
    "meta": "td.torrent-desc",
    "date": "td.torrent-date",
    "size": "td.torrent-size",
    "magnet": "a.magnet@href"
  },
  "detail": {
    "magnetSelector": ["a.magnet@href", "a[href^='magnet:']@href"],
    "magnetRegex": "magnet:\\?xt=urn:btih:[A-Za-z0-9]{32,40}[^\\s\"'<>]*",
    "streamRegex": "https?:\\/\\/[^\\s\"'<>]+\\.(?:mp4|m3u8)(?:[?#][^\\s\"'<>]*)?",
    "size": "td.torrent-size",
    "date": "time@datetime"
  }
}
```

### 4.2 `searchUrl` 与分页

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `searchUrl` | 是 | 列表页地址模板，必须以 `http://` 或 `https://` 开头；也可用别名 `search_url` / `url` |
| `pageParam` | 否 | 分页参数名，默认 `page`。**仅作声明**，真正的分页替换只认 `searchUrl` 里的 `{page}` 占位符 |

模板占位符：

- `{q}`：搜索关键词，替换前会做 `encodeURIComponent` 编码；
- `{page}`：页码，从 `1` 开始替换。

```json
"searchUrl": "https://example.com/search?q={q}&page={page}"
```

如果站点不需要关键词或分页，可以只写固定地址，例如 `https://example.com/latest`。

### 4.3 `list`：列表页规则

`list.item` 是唯一必填项，其余字段可选；缺省时会尽量从条目文本中自动推断标题、日期与体积。

| 字段 | 说明 |
| --- | --- |
| `item` | **必填**，匹配每个列表条目的 CSS 选择器；也可写在顶层 `item` |
| `title` | 标题选择器。未命中时自动取条目纯文本前 120 个字符 |
| `detailUrl` | 详情页链接选择器，通常写成 `a@href`；相对地址会基于列表页最终 URL 自动补全 |
| `cover` | 封面选择器，常用 `img@data-src||src`；相对地址会自动补全 |
| `meta` | 附加描述文本选择器，用于展示摘要，也参与日期/体积兜底识别 |
| `date` | 日期选择器，可配合 `@datetime` 读取属性 |
| `size` | 体积选择器 |
| `magnet` | 列表页就含磁力时的选择器；也接受别名 `magnetSelector`。引擎会从命中值中提取磁力 |

### 4.4 选择器语法（重点）

字段值统一遵循下面三种写法，**按字符串中最后一个 `@` 切分**：

| 写法 | 行为 |
| --- | --- |
| `selector` | 取第一个命中节点的 **文本**（自动压缩空白） |
| `selector@attr` | 取第一个命中节点的指定 **属性** |
| `selector@attr1||attr2` | 依次尝试属性，取第一个非空值 |

示例：

```json
{
  "detailUrl": "a.more@data-href||href",
  "cover": "img@data-src||src",
  "date": "time@datetime",
  "title": "h2.title"
}
```

要点：

- 想取文本就不要写 `@attr`；想取链接/图片地址才写 `@href`、`@src`、`@data-src`；
- `||` 是**属性兜底**，不是 CSS 选择器或文本兜底；
- 选择器本身可以包含 `[attr='value']`、伪类等标准 CSS 语法；
- `list` 下的选择器都只在**当前条目内部**查找；`detail` 下的选择器在**整个详情页**查找。

### 4.5 `detail`：详情页规则

当列表页没有磁力时，条目会标记 `needsDetail: true`，用户点击「获取磁力」后再抓取详情页。

| 字段 | 说明 |
| --- | --- |
| `magnetSelector` | 字符串或字符串数组，从详情页 HTML 中收集候选值后提取磁力；支持 `@attr` 与 `attr1||attr2` |
| `magnetRegex` | 正则字符串，直接在整个详情页 HTML 上匹配磁力链接（编译参数固定为 `gi`）。必须是合法正则 |
| `streamRegex` | 正则字符串，从详情页提取 `.mp4` / `.m3u8` 播放直链，同样按 `gi` 编译 |
| `size` | 详情页体积选择器 |
| `date` | 详情页日期选择器，也支持 `time@datetime` |

磁力提取顺序：

1. 先按 `magnetSelector` 收集；
2. 再按 `magnetRegex` 补充；
3. 若仍为空，则对整页 HTML 做一次兜底扫描。

> 正则写在 JSON 字符串里需要转义反斜杠：`\s` 要写成 `\\s`，`\"` 要写成 `\\\"`。建议先用最小样例测试再导入。

### 4.6 `headers` 与 `encoding`

| 字段 | 说明 |
| --- | --- |
| `headers` | 可选对象，声明希望附加的 HTTP 请求头，例如 `Accept-Language`。用于源包自描述与排障记录 |
| `encoding` | 可选字符串，声明页面预期的字符编码，例如 `utf-8`、`gbk`，便于排障 |

引擎在抓取时的实际行为：

- 默认发送桌面版 `User-Agent`、`Accept: text/html,...` 与 `Accept-Language: zh-CN,zh;q=0.9,en;q=0.8`；
- 响应体编码优先按响应头 `Content-Type` 的 `charset` 解码，缺失时回退 UTF-8；
- 单次请求默认超时 12 秒、响应体上限 3 MB，超限会截断。

### 4.7 解析细节

- **相对链接**：`detailUrl`、`cover` 会基于列表页最终 URL（考虑重定向）补全；
- **日期**：支持 `2026-01-02`、`2026/1/2`、`2026年1月2日`，也支持 `Date.parse` 可识别的格式，统一输出 `YYYY-MM-DD`；
- **体积**：识别 `TB/GB/MB/KB`（含 `TiB/GiB/MiB/KiB` 写法），统一输出如 `4.2GB`；
- **编号**：标题与文本中的 `ABC-123`、`FC2-PPV-1234567` 会自动识别并转大写；
- **磁力去重**：按 InfoHash 去重。

---

## 5. `tme_web`：Telegram 公开频道源

### 5.1 示例

```json
{
  "id": "tme-telegram-official",
  "name": "Telegram 官方公告频道",
  "type": "tme_web",
  "enabled": true,
  "channels": ["telegram"]
}
```

也支持单频道写法：

```json
{
  "id": "tme-demo",
  "name": "演示频道",
  "type": "tme_web",
  "channel": "@demo_channel"
}
```

### 5.2 字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `channels` | 二选一 | 频道数组，推荐写法；可放多个公开频道 |
| `channel` | 二选一 | 单个频道的兼容写法 |
| `channelUrl` | 否 | 单个频道的 URL 兼容写法 |

规则：

1. 至少提供 `channels`、`channel`、`channelUrl` 中的一种，否则报错；
2. 三种写法可以同时出现，引擎会合并后按规范化频道名去重；
3. 频道名允许以下输入，引擎会自动清洗：
   - `telegram`
   - `@telegram`
   - `t.me/telegram`
   - `t.me/s/telegram`
   - `https://t.me/s/telegram`
4. 清洗后的频道名必须匹配 `^[A-Za-z0-9_]{4,64}$`（4–64 位字母、数字、下划线）；
5. 实际抓取地址为 `https://t.me/s/<频道名>`，搜索时附加 `?q=<关键词>`。

### 5.3 抓取与展示

- 频道必须是**公开可预览**的，Telegram 限制网页预览的频道会返回「受限」；
- 会自动解析消息文本、图片/视频封面、视频直链、磁力、播放直链、公开外链；
- 媒体状态（`mediaStatus`）可能为 `playable_tg`、`playable_ext`、`tg_too_big`、`link_only`；
- 频道不存在、拼写错误或已删除时会返回 `not_found`。

---

## 6. `rss`：通用订阅源

### 6.1 示例

```json
{
  "id": "rss-ubuntu-blog",
  "name": "Ubuntu 官方博客 RSS",
  "type": "rss",
  "enabled": true,
  "url": "https://ubuntu.com/blog/feed",
  "maxItems": 50
}
```

### 6.2 字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `url` | 是 | 订阅地址，必须是合法 `http/https` URL；也接受别名 `feedUrl` / `searchUrl` |
| `maxItems` | 否 | 声明期望的条目上限。当前引擎在检索时按运行时 `limit`（默认 100）截断，`maxItems` 作为源包声明保留 |

### 6.3 支持范围

- RSS 2.0（`<item>`）与 Atom（`<entry>`）；
- 标题：`title`；
- 链接：`link`（Atom 读取 `href` 属性）；
- 正文：`description`、`summary`、`content:encoded`、`content`；
- 日期：`pubDate`、`updated`、`published`、`dc:date`；
- 封面：`enclosure`（`image/*`）、`media:content`、`media:thumbnail`、正文内联 `<img>`；
- 播放直链：`enclosure`（视频）或正文中的 `.mp4` / `.m3u8`；
- 体积：`enclosure` 的 `length` 字节数，或正文中的体积文本；
- 搜索：关键词非空时，仅保留标题/正文/编号中包含关键词的条目。

---

## 7. 一键导入

MagnetBox 的「源管理」支持三种导入方式：

1. **导入文件**：选择本地 `.json` 源包；
2. **从剪贴板导入**：直接粘贴源包 JSON 文本；
3. **从 URL 导入**：填写一个返回源包 JSON 的公开 `http/https` 地址。

导入行为：

- 支持完整源包（含 `schemaVersion`/`sources`）、裸数组 `[...]`，以及单个数据源对象；
- 按 `id` 合并：已存在的 `id` 会被更新，不存在则追加；
- 导入完成后会返回 `added`（新增）、`updated`（更新）、`total`（总数）；
- 导入不会自动开启被标记为 `enabled: false` 的源，可在列表中手动启停。

---

## 8. 「一键体检」排障指南

在「源管理」中点击某个源的「测试 / 体检」，引擎会做一次真实抓取并返回：

| 字段 | 含义 |
| --- | --- |
| `ok` | 是否基本可用 |
| `status` | 状态码（见下表） |
| `sampleCount` | 解析到的条目/消息数 |
| `magnetCount` | 去重后的磁力数量 |
| `message` | 人可读的说明 |
| `durationMs` | 本次体检耗时（毫秒） |

### 8.1 状态对照表

| `status` | 含义 | 常见原因与处理 |
| --- | --- | --- |
| `ok` | 抓取并解析成功 | 可正常检索 |
| `empty` | 页面可访问但没解析到条目 | `list.item` 写错、站点改版、关键词无结果 |
| `restricted` | 频道受 Telegram 网页预览限制 | 换一个公开可预览频道 |
| `not_found` | 频道不存在或已失效 | 检查频道名拼写、频道是否被删除 |
| `invalid` | 配置未通过校验 | 检查 `searchUrl`、`list.item`、正则、频道名格式 |
| `error` | 抓取过程出错 | 网络、代理、超时、HTTP 状态码、证书等问题 |

### 8.2 常见问题速查

**Q1：提示 `web_rule 数据源缺少合法的 searchUrl`**

检查 `searchUrl` 是否以 `http://` 或 `https://` 开头，且不是空字符串。

**Q2：提示 `web_rule 数据源缺少 list.item 选择器`**

必须提供 `list.item`（或在顶层写 `item`）。先用浏览器开发者工具确认条目容器的 CSS 选择器。

**Q3：提示 `detail.magnetRegex 不是合法正则`**

JSON 中的反斜杠要双写。例如匹配空白应写 `"\\s+"`，不要写 `"\s+"`。

**Q4：体检成功但 `sampleCount` 为 0（`empty`）**

- 列表页可能需要 JavaScript 渲染，`web_rule` 只解析静态 HTML；
- 选择器命中了 0 个节点，核对 `list.item`；
- 站点结构变化，重新抓取 DOM 更新选择器；
- 分页参数不对，先去掉 `{page}` 用首页验证。

**Q5：列表有结果但 `magnetCount` 为 0**

- 磁力可能只在详情页：确认 `detail.magnetSelector` / `magnetRegex`；
- 条目应显示「获取磁力」，点击后按需拉取详情；
- 详情链接选择器 `list.detailUrl` 未命中，导致 `detailUrl` 为空。

**Q6：详情页能打开但没有磁力**

按优先级排查：

1. `detail.magnetSelector` 是否命中 `<a href="magnet:...">`；
2. 若磁力写在脚本或属性中，改用 `detail.magnetRegex`；
3. 确认正则大小写与 `gi` 编译方式兼容；
4. 用「查看页面源代码」搜索 `magnet:?xt=urn:btih` 确认页面确实包含磁力。

**Q7：Telegram 频道体检返回 `restricted`**

该频道不允许网页预览。MagnetBox 使用 `t.me/s/<频道>` 公开预览，无法绕过此限制，请改用公开频道。

**Q8：RSS 中文乱码**

引擎优先读取响应头 `charset`。若站点未正确声明，可在源包中写 `"encoding": "gbk"` 作为记录，并通过更换镜像/订阅地址解决；必要时在「设置」中配置代理。

**Q9：请求超时（约 12 秒）或 HTTP 403/429**

- 目标站点可能限流或屏蔽数据中心 IP；
- 在「设置」中切换代理（直连 / 系统代理 / 自定义）；
- 降低检索频率，避免并发过高；
- 确认站点允许抓取，尊重其服务条款与 robots 规则。

**Q10：导入报 `sources[i] 的 id 重复`**

同一源包内不能出现重复 `id`。修改其中一个 `id` 后重新导入。

---

## 9. 最小可用模板

### 9.1 最小 `web_rule`

```json
{
  "schemaVersion": 1,
  "sources": [
    {
      "id": "demo",
      "name": "演示站",
      "type": "web_rule",
      "searchUrl": "https://example.com/search?q={q}&page={page}",
      "list": {
        "item": ".result",
        "title": ".title",
        "detailUrl": "a@href"
      },
      "detail": {
        "magnetSelector": ["a[href^='magnet:']@href"]
      }
    }
  ]
}
```

### 9.2 最小 `tme_web`

```json
{
  "schemaVersion": 1,
  "sources": [
    { "id": "tg", "name": "官方公告", "type": "tme_web", "channels": ["telegram"] }
  ]
}
```

### 9.3 最小 `rss`

```json
{
  "schemaVersion": 1,
  "sources": [
    { "id": "rss", "name": "Ubuntu 博客", "type": "rss", "url": "https://ubuntu.com/blog/feed" }
  ]
}
```

---

## 10. 校验自己的源包

在项目根目录执行（需要安装依赖）：

```bash
node -e "const fs=require('fs');const {validateSourcePack}=require('./src/engine/adapters');validateSourcePack(JSON.parse(fs.readFileSync('examples/sample-open-sources.json','utf8')));console.log('VALID')"
```

将路径替换为你的源包文件即可。输出 `VALID` 表示通过校验。更完整的示例见 `examples/sample-open-sources.json`。
