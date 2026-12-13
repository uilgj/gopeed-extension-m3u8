# Gopeed M3U8 / HLS 下载扩展

粘贴 m3u8 地址创建任务时，让 Gopeed 也能把 HLS 视频下载下来。

这个扩展做四件事：

1. 拉取 m3u8 播放列表（可带 Referer / Cookie / UA / TLS 指纹）；
2. 如果是主播放列表（master，多档码率），按「清晰度」设置挑一条；
3. 把结果交给 Gopeed 下载 —— `native` 模式交给原生 HLS 引擎下载并合并成单个视频，
   `segments` 模式展开成 `.ts` 分片逐个下载；
4. 从地址推断一个像样的文件名，而不是 `index.m3u8`。

---

## 一、先看版本前提（很重要）

Gopeed 的 HLS(m3u8) 支持是 **2.0.0** 才进内核的（2.0.0-beta.3 引入，PR #1515）。

| 你的 Gopeed | 建议模式 | 实际效果 |
| --- | --- | --- |
| 2.0.0 及以上（含 beta.3+） | `native` | 插件解析完把 m3u8 交给内核，内核拉分片、合并，输出一个可播放文件 |
| 1.9.x 及更早 | `segments` | 插件把分片展开成 `.ts` 文件列表，Gopeed 逐个下载，需要自己合并（附了脚本） |

> 如果你已经升到 2.0.0+，而且只是粘贴公开的 m3u8 直链，**其实不装插件也能下**。
> 插件真正的价值在于：主列表按清晰度选码流、带鉴权请求头、自动命名、以及兼容 1.x。

---

## 二、目录结构

```
gopeed-extension-m3u8/
├── manifest.json              扩展清单：触发规则、设置项
├── index.js                   全部逻辑（单文件，无构建步骤）
├── tools/merge-segments.ps1   segments 模式下载完后，用 ffmpeg 合并分片
└── test/
    ├── run.js                 本地测试（假 gopeed 运行时 + 假 fetch）
    └── fixtures/*.m3u8        测试用播放列表
```

## 三、本地安装（开发者模式）

1. 打开 Gopeed → 「扩展」页 → 在「安装」按钮上**连续点 5 次**，开启开发者模式
   （文档说明：开发者模式只在桌面平台有效）。
2. 在扩展页点按钮，用目录选择器选中**本目录**（含 `manifest.json` 的那一层）。
3. 复制一个 m3u8 地址，创建任务，看是否解析成功。
4. 日志在 Gopeed 安装目录的 `logs/extension.log` 里（`debug` 级别只在开发者模式安装的扩展里输出）。

改完 `index.js` 后重新创建任务即可生效（开发者模式每次解析都会重新读脚本）。

## 四、设置项

在 扩展 → 本扩展 → 设置 里修改：

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `native` | `native`：交给内核 HLS 引擎（需 2.0.0+）；`segments`：展开分片（兼容 1.x） |
| `quality` | `best` | `best` 最高码率 / `worst` 最低码率 / `720` 表示不超过 720p 的最高画质（可填 480、1080 等） |
| `outExt` | `mp4` | native 模式输出后缀，可改成 `ts`、`mkv` |
| `referer` | 空 | 站点校验来源时填，例如 `https://www.example.com/` |
| `userAgent` | 空 | 自定义 UA，留空不覆盖 |
| `cookie` | 空 | 需要登录态时填 |
| `fingerprint` | `none` | TLS 指纹模拟：`none` / `chrome` / `firefox` / `safari` |
| `maxSegments` | 3000 | segments 模式的分片数量上限，超了会报错让你改用 native |

## 五、工作流程

```
用户在 Gopeed 里粘贴 m3u8 地址
        │
        ▼  manifest.json 的 match.urls 命中 → 运行 index.js 的 onResolve
   fetch 播放列表（带 Referer/Cookie/UA）
        │
        ├─ 不是 #EXTM3U 开头 → 报错「不是有效的 m3u8」
        │
        ├─ 是主播放列表 → 按 quality 选一条码流（最多再往下钻 2 层）
        │
        ├─ native：ctx.res = { files: [{ name: "xxx.mp4", req: { url: 选中码流 } }] }
        │        └─ 内核 HLS 引擎下载分片并合并
        │
        └─ segments：ctx.res = { name: "目录名", files: [000.ts, 001.ts, ...] }
                 └─ Gopeed 逐个下载到同名目录，再用 tools/merge-segments.ps1 合并
```

几个实现上的注意点：

- 扩展脚本跑在 **goja** 里，不是 Node 也不是浏览器，所以不能用 `URL`、`Buffer`、`require`，
  相对地址解析是手写的（`resolveUrl`），兼容 `../`、协议相对 `//cdn/...`、`?query` 等情况；
- 代码里没有用 `async/await`，全部走 `Promise.then`，避免旧版 goja 的语法风险；
- 分片请求会继承播放列表的同套请求头，避免「播放列表能拉、分片 403」；
- 复用 Gopeed 在任务里带的 `req.extra.header`，你在创建任务时填的请求头不会丢。

## 六、本地测试（不需要装 Gopeed）

```powershell
cd gopeed-extension-m3u8
node test/run.js
```

测试用一个假的 `gopeed` 运行时和假的 `fetch`，覆盖：URL 解析、属性解析（`CODECS` 里的逗号）、
主/媒体播放列表解析、清晰度选择、native 模式、segments 模式、以及各种报错分支。
目前 16 项全部通过。

### segments 模式的合并脚本

需要本机有 `ffmpeg`（脚本会先在 PATH 里找，找不到再试 `E:\ffmpeg\bin\ffmpeg.exe`）。
Windows 默认执行策略禁止直接运行 `.ps1`，用这条命令跑：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\merge-segments.ps1 -Dir "D:\Downloads\demo"
```

参数：`-Dir` 分片目录（必填）、`-Out` 输出路径（默认 `<目录名>.mp4`）、
`-Reencode` 在 `-c copy` 因码流参数不一致失败时改用重新编码。

> 该脚本带 UTF-8 BOM 保存，Windows PowerShell 5.1 才能正确读取里面的中文注释。
> 用编辑器改它时注意别把 BOM 去掉，否则 5.1 会报「意外的标记 }」。

## 七、已知限制

- **直播流不支持**：没有 `#EXT-X-ENDLIST` 的 live 播放列表是滚动更新的，下载没有终点，
  扩展会在分片为空时报错，请用专门的录播工具。
- **加密分片**：`EXT-X-KEY` 为 AES-128 时，`segments` 模式拿到的 `.ts` 是加密的、不能直接播放；
  `native` 模式由内核处理密钥（内核有 `crypto.go`，支持 AES-128）。
- **音视频分离（fMP4 + 独立 AUDIO 轨道）**：插件会把主列表交给内核，让内核自己挑轨道；
  这种情况下 `quality` 设置不生效。
- **native 模式依赖内核对「扩展解析出来的 URL」也做 HLS 识别**。我按源码结构判断内核是按
  URL 后缀（`.m3u8`）识别协议的，但没有在自己的机器上跑过你的 Gopeed 版本。判断方法很简单：
  如果任务下载下来只有一个几十 KB 的 `.m3u8` 文件，说明内核没接管，把 `mode` 改成 `segments` 即可。
- 只处理以 `.m3u8` 结尾（或路径里含 `.m3u8`）的地址；网页地址里的视频流不在范围内。

## 八、发布到 GitHub，然后「用 URL 安装」

Gopeed 安装扩展的方式就是给它一个 **git 仓库地址**：它自己 `git clone` 下来读 `manifest.json`。
所以发布比想象的简单 —— 仓库根目录有 `manifest.json` + `index.js` 就够了，不用打包、不用构建产物。

发布前只需要改 `manifest.json` 里这几项：

| 字段 | 说明 |
| --- | --- |
| `author` | 你的 GitHub 用户名。扩展 ID 是 `<author>@<name>`，不填容易和别人撞名被覆盖安装 |
| `name` | 扩展名，建议保持 `m3u8` |
| `repository.url` | 你的仓库地址。**Gopeed 靠它检查更新**，填错就更新不了 |
| `homepage` | 可选，一般填同一个仓库地址 |
| `version` | semver，发新版本时递增，Gopeed 靠它比较新旧 |

### 1. 本地初始化仓库

```powershell
cd gopeed-extension-m3u8
git init -b main
git add -A
git commit -m "feat: m3u8/HLS download extension v1.0.0"
```

### 2. 在 GitHub 建空仓库并推送

网页上新建仓库时**不要**勾选「Add README / .gitignore / license」，否则会有冲突。然后：

```powershell
git remote add origin https://github.com/<你的用户名>/gopeed-extension-m3u8.git
git push -u origin main
```

### 3. 在 Gopeed 里用 URL 安装

打开「扩展」页，安装框里粘贴（**不要带 `.git` 后缀**，文档说可以省略）：

```
https://github.com/<你的用户名>/gopeed-extension-m3u8
```

- 仓库必须**公开**，私有仓库 Gopeed 一般 clone 不下来。
- 如果扩展放在仓库的子目录里，安装地址写成 `https://github.com/<用户名>/<仓库>#<子目录>`，
  同时在 `repository` 里加 `"directory": "<子目录>"`。
- 之后改代码 → 递增 `version` → push，扩展页点「检查更新」就能升级。
- 国内 clone GitHub 可能很慢，可以镜像到 Gitee / GitLab：安装地址换成镜像地址，
  `repository.url` 也建议改成你实际使用的那个。

### 4. 顺手做掉的小事

- 仓库名以 `gopeed-extension-` 开头，再给仓库打 `gopeed-extension` 标签，方便别人检索；
- 仓库已带 `.github/workflows/test.yml`，push 后 GitHub Actions 会自动跑 `node test/run.js`；
- 已带 MIT `LICENSE`，把里面的 `<your-name>` 换成你的名字；
- 已带 `icon.png`（512×512），Gopeed 扩展列表里会显示这个图标。

## 参考

- 扩展开发文档：<https://gopeed.com/zh/docs/dev-extension>
- 扩展 API 类型：<https://github.com/GopeedLab/gopeed-js>
- 官方示例：<https://github.com/GopeedLab/gopeed-extension-samples>
- HLS 支持 PR：<https://github.com/GopeedLab/gopeed/pull/1515>
