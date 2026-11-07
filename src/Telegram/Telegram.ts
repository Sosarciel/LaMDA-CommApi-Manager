import { Bot, ReplyKeyboardBuilder, TelegramApiError } from 'node-telegram-bot-api';
import { fromPath } from 'node-telegram-bot-api/node';
import { ProxyAgent, setGlobalDispatcher } from 'undici';
import { CommApiInterface, CommApiListenToolBase, SendMessageArg, SendVoiceArg, SendImageArg } from '../ChatPlantformInterface';
import { Failed, sleep, SLogger, Success, UtilFunc } from '@zwa73/utils';
import { Backoff, MediaCache } from '../Utils';
import { TelegramServiceData, TelegramUserId } from './Interface';
import { TextClipper } from '@sosraciel-lamda/text-processor';
import path from 'pathe';

/**Telegram sendPhoto 支持的图片扩展名 */
const SUPPORTED_IMG_EXT:readonly string[] = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
/**轮询失败后的退避参数 */
const POLL_BACKOFF = {
    /**初始退避 5秒 */
    baseDelay   : 5_000,
    /**最大退避 5分钟 */
    maxDelay    : 5 * 60_000,
    /**稳定运行60秒即视为已恢复 */
    stableWindow: 60_000,
} as const satisfies ConstructorParameters<typeof Backoff>[0];
/**getUpdates 冲突错误码 */
const TELEGRAM_CONFLICT_CODE = 409;

/**描述轮询错误 对409冲突给出可操作提示
 * @param err - 抛出的错误
 * @returns 描述文本
 */
const describePollError = (err:unknown)=>{
    if(err instanceof TelegramApiError){
        if(err.errorCode === TELEGRAM_CONFLICT_CODE)
            return '409 冲突: 该 bot token 上已有另一个 getUpdates 实例在轮询, '
                + '请确认没有重复启动实例(含 test-server)或残留进程';
        return `${err.errorCode}: ${err.description}`;
    }
    return String(err);
};

const unwarpRegex = /telegram\.(user)\.(.+)/;
const unwarpId = (text?: string) => {
    if (text === undefined || text == null) return undefined;
    const unwarped = unwarpRegex.exec(text)?.[2];
    if (unwarped != undefined) return unwarped;
    SLogger.warn(`TelegramApi unwarpId 获取了一个不合规的id, 已返回原值\ntext: ${text}`);
    return text;
};

/** Telegram 接口 (v2) */
export class TelegramApi extends CommApiListenToolBase implements CommApiInterface {
    charname: string;
    token: string;
    proxyUrl?: string;
    bot: Bot;
    /**轮询是否应保持运行 */
    private polling = false;
    /**轮询失败退避器 */
    private pollBackoff = new Backoff(POLL_BACKOFF);
    /**当前轮询循环任务 */
    private pollTask?:Promise<void>;

    constructor(private data: TelegramServiceData) {
        super();
        this.charname = data.charname;
        this.token = data.token;
        this.proxyUrl = data.proxy_url;

        // v2 基于标准 fetch 打造；Node 端使用 undici 配置全局网络代理
        if (this.proxyUrl) {
            const dispatcher = new ProxyAgent(this.proxyUrl);
            setGlobalDispatcher(dispatcher);
        }

        this.bot = new Bot(this.token,{
            timeoutMs:15000,
        });

        // v2 异常边界兜底，防止单个消息处理器异常阻断轮询
        this.bot.catch((err, ctx) => {
            SLogger.warn(`TelegramApi.onMessage 错误 (Update ID: ${ctx.update?.update_id}): `, err);
        });

        // v2 采用中间件 Context 风格
        this.bot.on('message', async (ctx) => {
            const msg = ctx.message;
            if (!msg) return;

            SLogger.http(`TelegramApi.onMessage ${this.charname}`, msg);
            try {
                const { text, from } = msg;
                const id = from?.id;
                if (id == undefined || text == undefined) return;

                const fixedUserId: TelegramUserId = `telegram.user.${id}`;
                this.invokeEvent('message', {
                    content: text,
                    userId: fixedUserId,
                    channelId: fixedUserId,
                    sourceSet: ['telegram', fixedUserId]
                });
            } catch (err) {
                SLogger.warn(`TelegramApi.onMessage 错误: `, err);
            }
        });

        //启动轮询(带重启, 见 start)
        void this.start();
    }

    /**启动轮询
     * Bot.startPolling 自身不含重启逻辑, 且会把 409 等非瞬时错误视为致命直接抛出,
     * 一次冲突就会让轮询永久终止(消息从此不再接收), 故此处包一层退避重启
     * @async
     */
    async start(){
        if(this.polling) return;
        this.polling = true;
        this.pollBackoff.reset();
        this.pollTask = this.pollLoop();
    }

    /**停止轮询
     * @async
     */
    async stop(){
        this.polling = false;
        this.bot.stop();
        //等待循环完全退出, 避免重新启动时库报 "startPolling is already running"
        await this.pollTask?.catch(()=>{});
        this.pollTask = undefined;
    }

    /**轮询主循环 异常后退避重启
     * @async
     */
    private async pollLoop(){
        while(this.polling){
            try{
                //正常返回说明轮询已被主动停止
                await this.bot.startPolling(undefined,{ timeout:10 });
                return;
            }catch(err){
                if(!this.polling) return;
                //避免在退避等待中被停止后仍然记录
                const { delay, retryCount } = this.pollBackoff.step();
                SLogger.error(
                    `TelegramApi 轮询中断 charname:${this.charname} 第${retryCount}次, `
                    + `${Math.round(delay / 1000)}秒后重启: ${describePollError(err)}`
                );
                await this.waitStop(delay);
            }
        }
    }

    /**可被停止打断的等待
     * @param ms - 等待毫秒数
     * @async
     */
    private async waitStop(ms:number){
        const endAt = Date.now() + ms;
        while(this.polling && Date.now() < endAt)
            await sleep(Math.min(500, Math.max(1, endAt - Date.now())));
    }

    getData() {
        return this.data;
    }

    async sendMessage(arg: SendMessageArg) {
        try {
            const { message, channelId } = arg;
            const fixcid = unwarpId(channelId)!;

            if (message == null || message.length <= 0) return true;

            // v2 可使用 ReplyKeyboardBuilder 流式构建键盘
            const replyMarkup = new ReplyKeyboardBuilder()
                .text('cmd:changechoice prev').text('cmd:changechoice next').text('cmd:getpreid')
                .row()
                .text('cmd:getaudio').text('cmd:save')
                .build({ resize_keyboard: true, one_time_keyboard: true });
            //.replace(/^\*(.+)\*$/gm,'*$1*');
            //mdmsg = "<div>"+
            //    message
            //        .replace(/^\*(.+)\*$/gm,'<em>$1</em>') +
            //        //.replace(/^(.+)$/gm,'<p style="margin-bottom: 0.25em;">$1</p>') +
            //    "</div>";
            const clip = (text: string) => TextClipper.clipMessage({
                text, maxLength: 3800, minLength: 3000,
                separators: [
                    /\r?\n/,
                    /[:：。；？！.;?!\n…~]/
                ],
            });
            const mdmsgList = clip(message.replace(/\n/gm, '\n\n'));

            const retryStatus = await UtilFunc.retryPromise({
                task:async () => {
                    try {
                        for (const mdmsg of mdmsgList) {
                            // v2 统一使用 bot.api.<method>({ 单对象参数 })
                            await this.bot.api.sendMessage({
                                chat_id: fixcid,
                                text: mdmsg,
                                parse_mode: 'Markdown',
                                reply_markup: replyMarkup
                            });
                        }
                        return Success;
                    } catch {
                        return undefined;
                    }
                },
                verify: v => v ?? Failed, 
                retry:{
                    tryDelay: 1000, tryInterval: -1, count: 3, logFlag: 'TelegramApi.sendMessage'
                }
            });

            if (retryStatus.completed == undefined) {
                SLogger.warn(`TelegramApi.sendMessage 发送md格式失败 尝试发送普通消息`);
                for (const idx in mdmsgList) SLogger.warn(`mdmsg[${idx}]: ${mdmsgList[idx]}`);
                const msgList = clip(message);
                for (const msg of msgList) {
                    await this.bot.api.sendMessage({
                        chat_id: fixcid,
                        text: msg,
                        reply_markup: replyMarkup
                    });
                }
            }
        } catch (err) {
            SLogger.warn(`TelegramApi.sendMessage 错误: `, err, `Arg: ${UtilFunc.stringifyJToken(arg, { space: 2, compress: true })}`);
            return false;
        }
        return true;
    }

    async sendVoice(arg: SendVoiceArg) {
        try {
            const { voiceFilePath, userId } = arg;
            const fixuid = unwarpId(userId)!;
            const transfp = await MediaCache.transcode2opusogg(voiceFilePath, 256);

            // v2 上传本地磁盘文件需使用 fromPath 包装
            await this.bot.api.sendVoice({
                chat_id: fixuid,
                voice: await fromPath(transfp)
            });
            return true;
        }catch(err){
            SLogger.warn(`TelegramApi.sendVoice 错误: `, err, `Arg: ${UtilFunc.stringifyJToken(arg, { space: 2, compress: true })}`);
            return false;
        }
    }

    async sendImage(arg: SendImageArg) {
        try {
            const { imageFilePath, userId } = arg;
            const fixuid = unwarpId(userId)!;

            // Telegram 支持 webp, 统一压缩为 webp; 已是 webp 则免去无意义的重复编码
            const sendPath = path.extname(imageFilePath).toLowerCase() === '.webp'
                ? imageFilePath
                : await MediaCache.transcode2webp(imageFilePath);

            // v2 上传本地磁盘文件需使用 fromPath 包装
            await this.bot.api.sendPhoto({
                chat_id: fixuid,
                photo: await fromPath(sendPath)
            });
            return true;
        }catch(err){
            SLogger.warn(`TelegramApi.sendImage 错误: `, err, `Arg: ${UtilFunc.stringifyJToken(arg, { space: 2, compress: true })}`);
            return false;
        }
    }
}