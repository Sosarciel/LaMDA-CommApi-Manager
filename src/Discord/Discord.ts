import { Bridge, BridgeInterface, LogLevel, PRecord, sleep, SLogger } from "@zwa73/utils";
import { Worker } from "worker_threads";
import { DiscordServiceData, DiscordWorkerServerInterface } from "./Interface";
import path from "path";
import { CommApiInterface, CommApiListenToolBase, SendMessageArg, CommApiSendTool, SendVoiceArg, SendImageArg } from "../ChatPlantformInterface";
import { Backoff, MediaCache } from "../Utils";

/**Discord 附件支持的图片扩展名
 * 对齐 discord.js 的 ALLOWED_EXTENSIONS
 */
const SUPPORTED_IMG_EXT:readonly string[] = ['.webp', '.png', '.jpg', '.jpeg', '.gif'];

const unwarpRegex = /discord\.(user|guild|channel)\.(.+)/;
const unwarpId = (text?:string) =>{
    if(text===undefined || text==null) return undefined;
    const unwarped = unwarpRegex.exec(text)?.[2];
    if(unwarped!=undefined) return unwarped;
    SLogger.warn(`DiscordApi unwarpId 获取了一个不合规的id, 已返回原值\ntext: ${text}`);
    return text;
};

/**Discord接口 */
export class DiscordApi extends CommApiListenToolBase implements CommApiInterface,DiscordWorkerServerInterface{
    worker?:Worker;
    taskMap:PRecord<string,(arg:boolean)=>void> = {};
    charname:string;
    bridge?:BridgeInterface<CommApiSendTool>;
    backoff = new Backoff();

    constructor(public data:DiscordServiceData){
        super();
        this.charname = data.charname;
        this.startWorker();
    }
    startWorker() {
        this.worker = new Worker(path.join(__dirname,'WorkerClient.js'),{workerData:this.data});
        this.bridge = Bridge.create<CommApiSendTool>({
            client:this,
            send:(data)=>this.worker?.postMessage(data),
            init:(onData)=>this.worker?.on('message',onData),

            // WorkerClient 均为耗时网络操作, 设为需accept且不允许重试
            needAccept:true,
            acceptedRetry:0,
            acceptedTimeout:0,
        });
        this.worker.on('exit', async (code) => {
            const { delay, retryCount, uptime } = this.backoff.step();

            SLogger.error(
                `DiscordWorkerClient 关闭 (退出码: ${code}), 本次运行: ${Math.round(uptime / 1000)}s, ` +
                `第 ${retryCount} 次重试, 将在 ${Math.round(delay / 1000)} 秒后重启...`
            );

            await sleep(delay);
            this.startWorker();
        });
        this.worker.on('error', (err) => {
            SLogger.error(`DiscordWorkerClient 错误: ${err.message}`);
        });
    }
    getData(){
        return this.data;
    }
    log(level:LogLevel,message:string){
        SLogger.log(level,message);
    }
    async sendMessage(arg: SendMessageArg){
        return this.bridge?.sendMessage({...arg,
            userId    : unwarpId(arg.userId)!,
            channelId : unwarpId(arg.channelId)!,
        })??false;
    }
    async sendVoice(arg: SendVoiceArg){
        const wavpath = await MediaCache.acodec2pcms16(arg.voiceFilePath);
        return this.bridge?.sendVoice({...arg,
            userId    : unwarpId(arg.userId)!,
            channelId : unwarpId(arg.channelId)!,
            voiceFilePath:wavpath
        })??false;
    }
    async sendImage(arg: SendImageArg){
        // Discord 支持 webp, 统一压缩为 webp; 已是 webp 则免去无意义的重复编码
        // 转码在主线程完成, worker 只负责发送
        const sendPath = path.extname(arg.imageFilePath).toLowerCase() === '.webp'
            ? arg.imageFilePath
            : await MediaCache.transcode2webp(arg.imageFilePath);
        return this.bridge?.sendImage({...arg,
            userId      : unwarpId(arg.userId)!,
            channelId   : unwarpId(arg.channelId)!,
            imageFilePath:sendPath
        })??false;
    }
}
