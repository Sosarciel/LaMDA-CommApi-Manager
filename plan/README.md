---
aliases: [CommApi-Manager 实施计划索引]
---
# CommApi-Manager 实施计划索引

> 本文档索引 CommApi-Manager 模块的所有实施计划

---

## 📋 进行中计划
```base
filters:
  and:
    - file.name != "README"
    - file.folder == "LaMDA-Module/Service-Manager/CommApi-Manager/plan"
views:
  - type: table
    name: 计划一览
    order:
      - file.name
      - aliases
      - file.mtime
    sort:
      - property: file.mtime
        direction: DESC

```

---

## 📁 已归档计划
```base
filters:
  and:
    - file.path.startsWith("LaMDA-Module/Service-Manager/CommApi-Manager/plan/archive")
views:
  - type: table
    name: 归档一览
    order:
      - file.name
      - aliases
      - file.mtime
    sort:
      - property: file.mtime
        direction: DESC

```

---

## 📖 计划简报

### Telegram 轮询中断与退避重启

**目标**: 修复 `startPolling` 因 409 冲突永久终止、导致 Telegram 消息不再接收的问题

**要点**:
- 库把 409 判为**非瞬时错误**直接抛出，`startPolling` 自身无重启逻辑，旧代码只记日志
- 改为 `start()` 驱动 `pollLoop()`，异常后退避重启（5s→10s→20s…上限 5 分钟）
- 按 `ServiceInterface` 补齐 `start`/`stop` 生命周期
- 复用并抽出 Discord 的 `Backoff` 到 `Utils.ts` 作为公用

**详情**: [[telegram-polling-resilience]]

### CommApi 图像发送接口扩展

**目标**: 为 `CommApiSendTool` 新增 `sendImage`，支持 jxl 等冷门格式经平台侧判断后转 png 发送

**要点**:
- 图像走 sharp，jxl 走 **`djxl` 命令行**（libvips 未编入 libjxl）
- 已移除 WASM 方案与 `src/Core/` 的转换 worker，转换全部回主线程
- `MediaCache.transcode2png` 为无条件转换工具，是否转换由各平台自行按扩展名判断
- 四个平台已实现，OB11 使用 `CQCodeTool.fileImage`
- 顺带修复了 P0「SelfIdEventTable 检测」的类型错误

> ⚠️ **部署要求**：目标机器必须安装 `djxl` 并加入 PATH，
> 否则 `CommApiManager` 初始化会直接抛错（刻意快速失败）。
> 下载：<https://github.com/libjxl/libjxl/releases>

**详情**: [[image-send-extension]]

### CommApi-Manager 模块优化与演进分析

**模块信息**:
- 包名: `@sosraciel-lamda/commapi-manager`
- 版本: 1.0.64
- 仓库: https://github.com/Sosarciel/LaMDA-CommApi-Manager

**核心问题**:
- ~~P0: SelfIdEventTable 检测 (2h)~~ ✅ 已解决 (2026-10-12, 见 [[image-send-extension]])
- P0: 异常传播 (4h)
- P1: 类型导出 (2h)
- P1: modify_modules (16h)
- P2: 平台抽象 (8h)
- P3: 消息队列 (16h)

**演进方向**:
- **短期** (1-2周): 修复 P0 问题、日志标准化
- **中期** (1-2月): modify_modules 重构、平台适配器抽象
- **长期** (3-6月): 消息队列、可观测性、新平台支持

---

*最后更新: 2026-11-08*
