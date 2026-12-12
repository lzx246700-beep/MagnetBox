# 磁力盒 MagnetBox

**纯净通用 · 纯本地运行 · 零中转 · 跨平台 macOS + Windows**

磁力盒（MagnetBox）是一款面向桌面端的公开源与磁力聚合检索工具。软件本体不内置任何站点地址或内容，所有数据源均由使用者通过开放的 `.json` 源规则包自行导入；检索在本机完成，不经过任何中转服务器，不上传搜索词与结果。

---

## 核心特性

- **多源并发聚合**：同时检索多个 `web_rule` 网页源、`tme_web` Telegram 公开频道与 `rss` 订阅源（默认并发上限 6），自动排序、去重、合并。
- **磁力提取与番号识别**：从列表页或详情页提取 `magnet:` 链接，按 InfoHash 去重；自动识别 `ABC-123`、`FC2-PPV-1234567` 等编号，并提取 4K / 1080P / 中字等质量标签。
- **按需详情补全**：列表页没有磁力时，点击「获取磁力」再抓取详情页，减少无效请求。
- **内置播放**：支持网页内 `.mp4` / `.m3u8`（HLS）直链播放，也可一键唤起系统下载器打开磁力。
- **老板键与隐私保护**：`⌘/Ctrl + L` 一键模糊/锁屏；支持本地 PIN 码锁定，锁定状态下业务 IPC 全部拦截。
- **代理配置**：支持直连、系统代理与自定义代理，适配不同网络环境。
- **纯本地存储**：源包、收藏、历史、设置与 PIN 均保存在本机，源包文件权限原子写入。
- **安全基线**：Electron `contextIsolation`、`sandbox`、禁用 `nodeIntegration`，外部协议仅放行 `http/https/magnet`，杜绝不安全 `innerHTML`。

---

## 系统要求

- macOS 12 及以上（Apple Silicon / arm64）
- Windows 10 / 11（x64）
- 无需安装 Node.js 即可运行打包后的安装包

---

## 快速开始

1. 下载并安装对应平台的安装包（macOS `.dmg` / Windows `.exe`）。
2. 首次打开如遇到系统安全提示，请参考下方「首次打开未签名应用」。
3. 打开「源管理」→「导入」，选择 `examples/sample-open-sources.json`，或粘贴/填写你自己的 `.json` 源包。
4. 在搜索框输入关键词，回车即可并发检索；点击卡片上的「获取磁力」可按需补全详情。

> 样例源包仅包含公开、无害的开源资讯与开源镜像示例，`web_rule` 演示规则默认停用，可按需启停。

---

## 开发与测试

```bash
# 安装依赖
npm install

# 启动开发版
npm start

# 运行单元测试
npm test

# 语法检查
npm run check
```

项目基于 Electron 35 + Node.js 24 + CommonJS + cheerio。

---

## 构建安装包

```bash
# 构建 macOS .dmg（输出到 dist/）
npm run dist:mac

# 构建 Windows .exe（NSIS 安装包，输出到 dist/）
npm run dist:win

# 仅生成未打包目录，便于调试
npm run dist:dir
```

构建资源配置见 `package.json` 的 `build` 字段：

- macOS 图标：`build/icon.icns`
- Windows 图标：`build/icon.png`
- 构建产物目录：`dist/`

---

## GitHub Actions 自动发布

仓库内置 `.github/workflows/release.yml`，支持两种触发方式：

- **推送版本标签**：`git tag v1.0.0 && git push origin v1.0.0`
- **手动触发**：在 GitHub Actions 页面选择 `Release` → `Run workflow`

流水线说明：

| Job | 运行环境 | 执行步骤 | 产物 |
| --- | --- | --- | --- |
| `build-mac` | `macos-latest` | `npm ci` → `npm test` → `npm run check` → `npm run dist:mac` | `dist/*.dmg`、`*.blockmap`、`latest-mac.yml` |
| `build-win` | `windows-latest` | `npm ci` → `npm test` → `npm run check` → `npm run dist:win` | `dist/*.exe`、`*.blockmap`、`latest.yml` |
| `release` | `ubuntu-latest` | 汇总两个平台的构建产物 | 当触发源为 `v*` 标签时，自动创建 GitHub Release 并上传附件 |

每次运行都会把安装包作为 Actions Artifact 上传；只有标签触发才会创建正式 Release。

---

## 首次打开未签名应用

本项目默认不做代码签名（`identity: null`）。因此 macOS 的 Gatekeeper 与 Windows 的 SmartScreen 可能提示「无法验证开发者」或「已保护你的电脑」。这是未签名应用的正常现象，**不是文件损坏**，按下面 2 步放行即可。

### macOS

方式一（推荐）：

1. 在「访达」中找到 `磁力盒.app`（或 `.dmg` 中的应用），**按住 Control 键点击**（或右键）图标，选择「打开」。
2. 弹窗中再次点击「打开」，之后系统会记住该选择，可正常双击启动。

方式二（已被拦截时）：

1. 打开「系统设置」→「隐私与安全性」，在页面底部找到被拦截的 MagnetBox 提示。
2. 点击「仍要打开」，输入系统密码确认，再次启动即可。

如仍无法打开，可在「终端」执行一次：

```bash
xattr -dr com.apple.quarantine /Applications/磁力盒.app
```

### Windows

1. 双击 `.exe` 安装包，SmartScreen 提示「Windows 已保护你的电脑」时，点击「**更多信息**」。
2. 点击「**仍要运行**」，即可继续安装。

> 请仅从本项目官方 Release 页面下载安装包，避免使用来源不明的文件。

---

## 源规则包与文档

- 样例源包：[`examples/sample-open-sources.json`](examples/sample-open-sources.json)
- 编写指南：[`docs/source-pack-guide.md`](docs/source-pack-guide.md)

源包支持三类源：

- `web_rule`：网页列表 + 详情规则，字段覆盖 `searchUrl`、`list`、`detail`、选择器 `selector@attr||attr2` 等；
- `tme_web`：Telegram 公开频道网页预览；
- `rss`：RSS 2.0 / Atom 通用订阅。

导入后可在「源管理」中逐个「一键体检」，查看抓取状态、条目数与磁力数，快速定位选择器或网络问题。

---

## 目录结构

```
MagnetBox/
├─ src/
│  ├─ engine/          # http / extract / adapters / runner
│  ├─ main.js          # Electron 主进程与 IPC
│  ├─ preload.js       # 受限 contextBridge
│  └─ storage.js       # 本地持久化、PIN、源包导入导出
├─ web/                # 渲染层界面与播放器
├─ examples/           # 公开无害样例源包
├─ docs/               # 源规则包编写指南
├─ build/              # 应用图标（icon.png / icon.icns）
├─ tests/              # node:test 单元测试
└─ .github/workflows/  # 多平台自动构建与发布
```

---

## 合规声明

MagnetBox 仅提供通用的公开数据源检索能力，不内置、不托管、不分发任何资源内容。使用者应自行确保所配置的数据源与检索行为符合当地法律法规及目标站点的服务条款。请勿将本工具用于任何违法或侵权用途。

---

## License

MIT
