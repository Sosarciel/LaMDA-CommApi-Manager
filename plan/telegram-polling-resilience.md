---
aliases: [Telegram 轮询中断与退避重启]
---
# Telegram 轮询中断与退避重启

> 修复 `startPolling` 因 409 冲突而永久终止、导致消息不再接收的问题

---

## 现象

生产日志中出现：

```
[19:53:39] [ERROR]: TelegramApi startPolling 启动失败:
TelegramApiError: 409: Conflict: terminated by other getUpdates request;
make sure that only one bot instance is running
```

**此后轮询不再重试，消息彻底停止接收**，直到进程重启。

---

## 根因

### 库把 409 视为致命错误

`node-telegram-bot-api@2.1.0` 的错误分级在 `dist/core/errors.cjs`：

```js
function isTransientError(err) {
    if (err instanceof NetworkError || err instanceof TimeoutError) return true;
    if (err instanceof TelegramApiError)
        return err.errorCode === 429 || err.errorCode >= 500;
    return false;
}
```

实测确认：

| 错误码 | `isTransientError` | 含义 |
|---|---|---|
| **409** | **false** | 冲突，库视为**致命** |
| 429 | true | 限流，库内部自动重试 |
| 500 | true | 服务端故障，库内部自动重试 |

`dist/core/longpoll.cjs` 据此决定是否抛出：

```js
if (!retry || !isTransientError(err))
    throw err;   // ← 409 直接抛出，退出轮询循环
```

### `startPolling` 自身没有重启逻辑

`dist/core/bot.cjs`：

```js
async startPolling(source, options) {
    ...
    try {
        for await (const update of iterable) { ... }
    } finally {
        this.running = false;   // 只复位标志，没有 catch
    }
}
```

异常**不做任何处理**直接向调用方冒泡。

### 旧代码只记录日志

```ts
this.bot.startPolling(undefined,{ timeout:10 }).catch(err => {
    SLogger.error(`TelegramApi startPolling 启动失败: `, err);   // 仅日志
});
```

一次性 promise 链路，catch 完就结束，**没有任何重启路径**。

对照实测（打桩使 `startPolling` 抛 409 后观察 25 秒）：

```
25 秒内 startPolling 调用次数=1   ← 确认永久终止
```

---

## 修复

### 退避重启循环

`TelegramApi` 改为由 `start()` 驱动 `pollLoop()`，异常后退避重试：

```ts
async start(){
    if(this.polling) return;
    this.polling = true;
    this.pollBackoff.reset();
    this.pollTask = this.pollLoop();
}

private async pollLoop(){
    while(this.polling){
        try{
            //正常返回说明轮询已被主动停止
            await this.bot.startPolling(undefined,{ timeout:10 });
            return;
        }catch(err){
            if(!this.polling) return;
            const { delay, retryCount } = this.pollBackoff.step();
            SLogger.error(`TelegramApi 轮询中断 charname:${this.charname} 第${retryCount}次, `
                + `${Math.round(delay/1000)}秒后重启: ${describePollError(err)}`);
            await this.waitStop(delay);
        }
    }
}
```

### 同时补齐 `start` / `stop` 服务生命周期

原先轮询在构造函数里就地启动，无法优雅停止。现按 `ServiceInterface` 约定实现：

- `start()` —— 幂等，`polling` 已为真则直接返回
- `stop()` —— 置 `polling=false`、`bot.stop()` 中止，并 **await 轮询任务完全退出**
  （否则重新启动时库会抛 `startPolling is already running`）

构造函数末尾 `void this.start()` 保留，因此即使调用方不调 `start()` 也能工作；
`ServiceManager` 的 `startIns` 再次调用时由幂等判断吸收。

### 退避等待必须可中断

`stop()` 要等待轮询退出，而退避可能长达 5 分钟。若用普通 `sleep`，
停止操作会被阻塞至退避结束。故用短步轮询实现：

```ts
private async waitStop(ms:number){
    const endAt = Date.now() + ms;
    while(this.polling && Date.now() < endAt)
        await sleep(Math.min(500, Math.max(1, endAt - Date.now())));
}
```

---

## 复用 `Backoff`（从 Discord 抽出）

Discord 侧已有一个实现相同语义的指数退避类。按其能力对本需求完全够用，
故**抽到 `Utils.ts` 作为公用**，Discord 与 Telegram 共用一份实现：

| 位置 | 变化 |
|---|---|
| `src/Utils.ts` | 新增 `export class Backoff`（补齐 JSDoc） |
| `src/Discord/Discord.ts` | 删除本地定义，改为 `import { Backoff, MediaCache } from "../Utils"` |
| `src/Telegram/Telegram.ts` | 新增 `pollBackoff = new Backoff(POLL_BACKOFF)` |

Telegram 的退避参数（相较 Discord 默认更激进，因为轮询中断需尽快恢复）：

```ts
const POLL_BACKOFF = {
    baseDelay   : 5_000,        // 初始 5 秒
    maxDelay    : 5 * 60_000,   // 上限 5 分钟
    stableWindow: 60_000,       // 稳定运行 60 秒即重置计数
} as const satisfies ConstructorParameters<typeof Backoff>[0];
```

`Backoff` 自带 `stableWindow` 判定：连续失败间隔内按 `factor` 指数增长，
若两次失败间稳定运行超过窗口则自动归零 —— 正好替代手写的计数器。

**导出影响**：`src/index.ts` 仅导出 `./Telegram`、`./ChatPlantformInterface`、
`./CommApiManager`，`Utils` 与 `Discord` 均非公共入口，
故 `Backoff` 的移动不改变包对外 API。

---

## 验证

打桩使 `startPolling` 前两次抛 409、第三次正常返回：

```
[桩] 第1次 startPolling -> 抛 409
ERROR: TelegramApi 轮询中断 charname:TestChar 第1次, 5秒后重启: 409 冲突: ...
[桩] 第2次 startPolling -> 抛 409
ERROR: TelegramApi 轮询中断 charname:TestChar 第2次, 10秒后重启: 409 冲突: ...
[桩] 第3次 startPolling -> 正常返回

实际调用次数=3   第1->2次间隔=5.0s   第2->3次间隔=10.0s
```

退避序列 `5s → 10s → 20s → ... → 5min` 符合预期，轮询未被永久终止。

---

## 运维提示：409 的成因

409 表示**同一 bot token 上已有另一个 `getUpdates` 在轮询**。Telegram 会终止先前的
请求，两个实例互相踢，谁都无法稳定收消息。常见来源：

- `server` 与 `test-server` 同时运行并配置了同一 token
- 旧进程未完全退出（残留 node 进程仍持有轮询）
- 多个角色（charname）配置了同一 token

**退避重启只能保证「冲突消除后自动恢复」，无法解决冲突本身。**
看到该日志时应检查是否存在重复实例或残留进程。

---

## 已知未处理

- `isRuning()` 未改写，仍恒为 `true`（继承自 `CommApiListenToolBase`）。
  若后续需要让 `ServiceManager` 感知轮询健康状态，应改为反映 `polling` 与 `bot.isRunning()`。
- 仅 Telegram 存在此问题；Discord 为 worker 崩溃重连，KOOK/OneBot 的推送模型不涉及长轮询。

---

*创建于: 2026-11-08*
