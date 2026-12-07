---
aliases: [CommApi 图像发送接口扩展]
---
# CommApi 图像发送接口扩展

## 背景

`CommApiSendTool` 原本只提供 `sendMessage` 与 `sendVoice` 两个能力，缺少图像发送。
业务侧存在发送 **jxl(JPEG XL)** 等冷门格式图片的需求，而各通讯平台对图片格式的支持范围不一，
若不统一兜底，冷门格式会被平台直接拒收。

## 目标

为 `CommApiSendTool` 扩展 `sendImage` 能力，使调用方只需给出本地图片路径，
由各平台适配器自行判断格式兼容性，并在必要时转换后再发送。

## 设计决策

| 决策点 | 结论 | 理由 |
|---|---|---|
| 图像处理库 | **sharp** | 纯粹的图像库，与音频链路解耦 |
| ffmpeg 的职责 | **仅音频**，不为图像扩展 | `FfmpegFlow` 的输入流硬编码为 `[0:a]`，本就是音频抽象 |
| jxl 解码 | **`djxl` 命令行** | sharp/libvips 0.35.5 未编入 libjxl，`format.jxl` 全能力为 false；官方 CLI 解码快 5 倍且不阻塞事件循环 |
| 转换工具归属 | `MediaCache.transcode2{webp,png}` | **无条件转换**，不做任何格式推断 |
| 是否转换的判断 | **各平台适配器自行判断** | 各平台白名单不同，判断属于平台私事 |
| 判断依据 | **文件扩展名** | 与 `ensureCache` 用 `path.parse().name` 生成缓存名的既有风格一致 |
| 接口形状 | 单图 `imageFilePath: string` | 与 `sendVoice` 严格对称 |
| **不做同格式平转** | 已是目标格式则直发 | png→png 这类转换纯属无效开销 |

## 各平台格式策略

| 平台 | 策略 | 依据 |
|---|---|---|
| Telegram | **压 webp**（已是 webp 则直发） | 官方未限制格式，webp 可显著减小体积 |
| Discord | **压 webp**（已是 webp 则直发） | `ALLOWED_EXTENSIONS` 含 webp |
| KOOK | 白名单 `jpg/jpeg/png/gif` 直发，其余转 png | 官方文档明确仅支持 jpeg/gif/png |
| OB11 ×3 | 白名单 `jpg/jpeg/png/gif` 直发，其余转 png | 规范无白名单，协议端不一 |

> OB11 使用 `fileImage` 而非 `base64Image`：`fileImage` 与已在生产验证的 `fileRecord` 同构，
> 而 `base64` 形式的支持与否取决于协议端是否实现，不可预测。

### 为何不使用 PNG 调色板量化

PNG 缩体积的唯一有效手段是 **调色板量化**（`palette: true`），单靠 zlib 无损压缩对照片几乎无效。
但调色板会把图像压到 **256 色**，对渐变图像产生肉眼可见的**色带**，破坏严重，故不采用。

实测（1200x800 照片类图像）：

| 方式 | 体积 | 相对源 |
|---|---|---|
| 源 png | 2685 KB | 100% |
| png 仅 zlib 无损 | 2682 KB | 99.9% ← 几乎无效 |
| png 调色板 256 色 | 546 KB | 20.3% ← 但画质破坏 |

因此 png 路径只做**无损编码**（`compressionLevel: 9`），仅用于「平台不支持原格式」的兜底。
需要真正压体积时走 **webp**。

> 注意：不可给 `png()` 传 `effort`——sharp 文档注明该参数会**隐式置 `palette: true`**。

## 实施内容

### 依赖

- npm：`sharp@^0.35.5`
- **外部命令：`djxl`**（jxl 解码，经 PATH 查找，非 npm 依赖）

> 安装须在 workspace 根执行 `npm i <pkg> -w "@sosraciel-lamda/commapi-manager"`。
> 在模块目录内独立安装会因 `@sosraciel-lamda/*` 不在公共 registry 而报 404。

### 改动文件

| 文件 | 改动 |
|---|---|
| `src/ChatPlantformInterface.ts` | 新增 `SendImageArg` 与 `CommApiSendTool.sendImage` |
| `src/Utils.ts` | 新增 `MediaCache.transcode2webp` / `transcode2png` 与 `ensureJxlCli`；`runDjxl` 子进程封装 |
| `src/CommApiManager.ts` | `initInject` 中调用 `ensureJxlCli()` 做启动校验 |
| `src/Telegram/Telegram.ts` | 压 webp + `sendPhoto` + `fromPath` |
| `src/Discord/Discord.ts` | 主线程压 webp，桥接至 worker |
| `src/Discord/WorkerClient.ts` | `AttachmentBuilder` 发送 |
| `src/KOOK/KOOK.ts` | 白名单判断 + `uploadMedia` + 卡片 `container > image` |
| `src/OneBot/OneBot.ts` | `sendImage` 转发至 `ast` |
| `src/OneBot/ActivateSendTool/Utils.ts` | **新增** `fixImagePath` 共享格式判断 |
| `src/OneBot/ActivateSendTool/{QQ,KOOK,QQOfficial}.ts` | `fileImage` 发送 |
| `src/Utils.ts` (顺带) | `AudioCache` 重命名为 `MediaCache`，混装音频与图像转换 |

### jxl 解码：为什么用 CLI 而非 WASM

最初实现走 `@jsquash/jxl` WASM，后被官方 CLI 取代。**WASM 的根本缺陷是同步执行**：
Emscripten 编译产物一旦开始解码就会跑到结束，`await` 只是「等它跑完」，
**中途没有任何 yield 点**，整个线程的事件循环被独占。

对同一张 1472x1920 的 SD 产出 jxl 实测：

| 指标 | `@jsquash/jxl` WASM | `djxl` CLI |
|---|---|---|
| jxl → png | 2207ms | **409ms** |
| jxl → webp | 2199ms | **952ms** |
| 事件循环最大卡顿 | **1384ms** | **28ms** |
| PNG 产物 | 4384 KB | **3148 KB**（更小） |
| 像素差异 | — | **0 / 11304960** |

`djxl` 为原生 AVX2 静态二进制，进程启动开销仅约 20ms，且子进程是**真正的异步 IO**，
完全不占用 JS 事件循环——这才是彻底解决卡顿的关键。产物经逐像素比对与旧 WASM 路径**完全一致**。

> `djxl` 仅能输出 PNG/APNG/JPEG/PPM 等，**不支持 webp**。
> 故 webp 路径为 `djxl → png(经 stdout) → sharp → webp`，省去临时文件。

### 转换架构（已移除 worker）

图像转换现全部在**主线程**完成，不再有 worker 线程与 Bridge：

```
MediaCache.transcode2{webp,png}(input)
        │
        ├─ .jxl  → spawn djxl  ──────────▶ png 直接落盘
        │                                 └▶ 或经 stdout 取 png 缓冲 → sharp
        └─ 其余  → sharp 编码为 png / webp
```

**移除的理由**：原先引入 worker 的两大动因——「隔离 `globalThis.fetch` patch」与
「不阻塞主线程」——在改用 CLI 后**双双消失**：不再需要 patch fetch，
子进程也不占用事件循环。残余的 sharp 编码走 libuv 线程池，实测最大卡顿仅数十毫秒。

随之删除的部件：`src/Core/`（`ImageWorkerPool` / `ImageWorkerClient`）、
`patchJxlFetch`、`@jsquash/jxl` 依赖、Bridge 超时调参。

> jxl 解码失败会**直接抛出**（不再像旧 worker 那样吞掉异常返回 `false`），
> 且缓存文件不生成，下次调用会重试。

### 部署要求：必须安装 djxl

`djxl` **不是 npm 依赖**，仅通过 PATH 查找。启动时 `CommApiManager.initInject`
会调用 `ensureJxlCli()` 做**同步校验**（`spawnSync djxl --version`），
**未检测到即抛出异常使初始化失败**，不会拖到首次转换才暴露。

安装方式：从 <https://github.com/libjxl/libjxl/releases> 下载对应平台包，
将其 `bin` 目录加入 PATH。

> **注意 PATH 的作用域**：目录若只加在**用户级** PATH，以 Windows 服务方式运行
> （不同账户）时**不生效**，需加入机器级 PATH；且**已在运行的进程不会继承**新变量，
> 需重启服务。

> **教训**：验证类型正确性时不能只在本模块的 tsconfig 下跑 `tsc`。
> 本模块 `@types/node` 为 22，而消费方 `server` 为 24，类型定义存在差异。
> 跨环境验证命令：
> `npx tsc --noEmit --typeRoots "<server>/node_modules/@types"`

### 顺带修复

`src/OneBot/OneBot.ts` 的 `SelfIdEventTable` 类型定义存在既有编译错误（TS2536），
根因是 `EventSystem._table` 的值类型为 `Record<string, EventData>` 而非数组，
原代码用 `[number]` 索引。已修正为 `[string]`。
该问题即 `plan/README.md` 中所列的 P0「SelfIdEventTable 检测」。

## 验证

- `tsc --noEmit` 零错误（模块自身 `@types/node` 22 与 server 的 24 两套环境均通过）
- `npm run compile` 编译通过；`dist/` 中不再有 `Core/` 产物
- 源码残留检查：`ImageWorker` / `jsquash` / `patchJxlFetch` 均已清零
- 端到端实测（使用编译产物 `dist/`，1472x1920 真实 SD 产出 jxl，11 项全通过）：
  - **jxl → png**：产物 3148 KB，与 `djxl` 直接输出**逐像素一致（差异 0）**
  - **与旧 WASM 产物逐像素一致（差异 0）** —— 迁移零质量损失
  - **jxl → webp**：产物 194 KB
  - **缓存命中**：二次调用 1ms 返回同一路径
  - **非 jxl 路径**：`png → png`、`png → webp` 均正常
  - **并发 4 个 jxl**：总耗时约 900ms；事件循环最大卡顿中位 **20ms**、最差 **93ms**
    （旧 WASM 方案 **1384ms**）
  - **PATH 缺失时**：`ensureJxlCli()` 抛出异常并打印下载地址

> 卡顿测量说明：单个 djxl 的卡顿稳定在 **16ms**，即 Windows 定时器精度（约 15.6ms）的
> 测量底噪，并非真实阻塞。偶发的 ~90ms 出现在 4 个并发时，属 Node 内部
> （GC / 子进程退出事件）开销——纯 `spawn --version` ×4 仅 12ms，
> 说明进程创建本身极轻。

## 范围说明

`CommApi-Manager` 侧已完成。
`test-server` 的 Admin 链路已同步补上 `sendImage`：
`AdminServerHandler.sender` 转发至 `bridge.onImage`，`AdminClient.onImage` 打印图片路径。

`server/`（小规模生产环境）尚未同步，其 `AdminServerHandler` 同样需补 `sendImage`。

> **部署必读**：升级到本版本后，目标机器必须先安装 `djxl` 并加入 PATH，
> 否则 `CommApiManager` 初始化会直接失败（这是刻意的快速失败设计）。

## 已知事项

`MediaCache.ensureCache` 的缓存键为「源文件基名 + 目标扩展名」，不含源扩展名。
因此同一基名的不同格式源（如 `a.jpg` 与 `a.jxl`）会共用同一份 `a.png` 缓存。
此行为与音频侧一致，属既定设计，本次不做改动。

---

*创建于 2026-10-12　最后更新: 2026-11-08（jxl 解码由 WASM 改为 djxl 命令行）*
