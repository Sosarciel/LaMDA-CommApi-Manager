import { spawn, spawnSync } from 'node:child_process';
import { SLogger, UtilFT } from '@zwa73/utils';
import path from 'pathe';
import sharp from 'sharp';
import { FfmpegFlow } from '@zwa73/audio-utils';

/**指数退避器
 * 用于连接/轮询等「失败后退避重试」场景
 * 连续失败按 factor 指数增长等待时间, 稳定运行超过 stableWindow 后自动重置计数
 */
export class Backoff {
    /**初始延迟 */
    baseDelay: number;
    /**单次最大延迟 */
    maxDelay: number;
    /**稳定运行窗口 */
    stableWindow: number;
    /**退避乘数 */
    factor: number;
    /**重试计数器 */
    private retryCount = 0;
    /**上一次step时间 */
    private lastStepTime = Date.now();

    constructor(param?: {
        /**初始延迟 默认 5秒 */
        baseDelay?: number;
        /**单次最大延迟 默认 15分钟 */
        maxDelay?: number;
        /**稳定运行窗口 默认 30分钟 */
        stableWindow?: number;
        /**退避乘数 默认 2 */
        factor?: number;
    }) {
        const {
            baseDelay = 5 * 1000,
            factor = 2,
            maxDelay = 15 * 60 * 1000,
            stableWindow = 30 * 60 * 1000,
        } = param??{};
        this.baseDelay      = baseDelay;
        this.maxDelay       = maxDelay;
        this.stableWindow   = stableWindow;
        this.factor         = factor;
    }

    /**每次失败重连时调用一次
     * 自动判断是否属于稳定窗口内的连续重试, 并返回应等待的延迟
     * @returns 本次应等待的延迟, 累计重试次数, 距上次step的运行时长
     */
    step() {
        const now = Date.now();
        const uptime = now - this.lastStepTime;

        if (uptime >= this.stableWindow) {
            this.retryCount = 0;
        }
        this.lastStepTime = now;

        const delay = Math.min(this.baseDelay * Math.pow(this.factor, this.retryCount), this.maxDelay);
        this.retryCount++;

        return {
            delay,
            retryCount: this.retryCount,
            uptime,
        };
    }

    /**重置退避计数 */
    reset() {
        this.retryCount = 0;
        this.lastStepTime = 0;
    }
}

/**jxl 解码命令行工具名 仅依赖 PATH */
const DJXL_CMD = 'djxl';
/**jxl 工具发布地址 用于缺失时提示 */
const JXL_RELEASE_URL = 'https://github.com/libjxl/libjxl/releases';

/**图像转 PNG 目标格式参数
 * 仅做无损编码, 不启用调色板量化
 * 调色板(256色)对图像破坏严重, 视觉上可见色带, 不采用
 * 注意不可给 effort: sharp 该参数会隐式置 palette 为 true
 */
const PNG_OPTIONS = {
    compressionLevel : 9,
    palette          : false,
} as const;

/**图像转 WEBP 目标格式参数 */
const WEBP_OPTIONS = {
    smartSubsample: true,
    quality       : 90,
    effort        : 6,
} as const;

/**执行 djxl 子进程
 * 以参数数组直接 spawn 而不经 shell, 避免文件路径被 shell 解析
 * 子进程是真正的异步 IO, 不占用事件循环
 * @param args - djxl 参数列表
 * @returns 子进程的标准输出
 * @async
 */
const runDjxl = (args:string[])=>new Promise<Buffer>((resolve,reject)=>{
    const proc = spawn(DJXL_CMD, args, { stdio:['ignore','pipe','pipe'] });
    const outChunks:Buffer[] = [];
    let errText = '';
    proc.stdout.on('data',(chunk:Buffer)=>outChunks.push(chunk));
    proc.stderr.on('data',(chunk:Buffer)=>errText += chunk.toString());
    proc.on('error',reject);
    proc.on('close',(code)=>{
        if(code === 0) return resolve(Buffer.concat(outChunks));
        reject(new Error(`djxl 执行失败 code:${code} ${errText}`));
    });
});

/**校验 jxl 解码命令可用
 * 仅依赖 PATH. jxl 解码依赖该命令, 故在初始化时立即校验,
 * 缺失则直接抛出, 避免拖到首次转换时才暴露
 * @throws djxl 命令不可用时抛出
 */
export const ensureJxlCli = ()=>{
    const probe = spawnSync(DJXL_CMD, ['--version'], { stdio:'ignore' });
    if(probe.error == null && probe.status === 0) return;

    SLogger.error(`未检测到 djxl 命令, jxl 解码依赖该命令, `
        + `请从 ${JXL_RELEASE_URL} 下载后将其所在目录加入 PATH`);
    throw new Error('djxl 命令不可用');
};

export class MediaCache{
    static CACHE_PATH = "";

    /**确认缓存目录 */
    static async ensureCache(category:string,ext:string,input:string){
        const funcCache = path.join(MediaCache.CACHE_PATH,category);
        await UtilFT.ensurePathExists(funcCache, { dir: true });
        const converTmp = path.join(funcCache, path.parse(input).name+ext);
        if (await UtilFT.pathExists(converTmp))
            return {hasCache:true,cachePath:converTmp};
        return {hasCache:false,cachePath:converTmp};;
    }

    /**转为 pcm_s16le 的wav */
    static acodec2pcms16 = async (input:string, ar?: number)=>{
        const {cachePath,hasCache} = await MediaCache.ensureCache('acodec2pcms16','.wav',input);
        if (hasCache) return cachePath;

        const flow = FfmpegFlow.pcm({codec:"pcm_s16le",format:"wav"});
        if(ar) flow.resample({rate:ar});
        await flow.apply(input,cachePath);

        return cachePath;
    };

    /**转为 pcm_s32le 的wav */
    static acodec2pcms32 = async (input:string)=>{
        const {cachePath,hasCache} = await MediaCache.ensureCache('acodec2pcms32','.wav',input);
        if (hasCache) return cachePath;

        const flow = FfmpegFlow.pcm({codec:"pcm_s32le",format:"wav"});
        await flow.apply(input,cachePath);

        return cachePath;
    };

    /** 转换为 MP3 */
    static transcode2mp3 = async (input: string, bitrate?: number) => {
        const {cachePath,hasCache} = await MediaCache.ensureCache('transcode2mp3','.mp3',input);
        if (hasCache) return cachePath;

        const flow = FfmpegFlow.mp3lame({format:"mp3",bitrate});
        await flow.apply(input,cachePath);

        return cachePath;
    };

    /** 转换为 OGG */
    static transcode2ogg = async (input: string, quality?: number) => {
        const {cachePath,hasCache} = await MediaCache.ensureCache('transcode2ogg','.ogg',input);
        if (hasCache) return cachePath;

        const flow = FfmpegFlow.vorbis({format:"ogg",quality});
        await flow.apply(input,cachePath);

        return cachePath;
    };

    /** 转换为 OGG */
    static transcode2opusogg = async (input: string, bitrate: number) => {
        const {cachePath,hasCache} = await MediaCache.ensureCache('transcode2opusogg','.ogg',input);
        if (hasCache) return cachePath;

        const flow = FfmpegFlow.opus({format:"ogg",bitrate});
        await flow.apply(input,cachePath);

        return cachePath;
    };

    /** 转换为 PNG
     * 无条件转换, 不做格式判断
     * jxl 因 libvips 未编入 libjxl 改由 djxl 命令行解码, 其余格式由 sharp 直接编码
     */
    static transcode2png = async (input: string) => {
        const {cachePath,hasCache} = await MediaCache.ensureCache('transcode2png','.png',input);
        if (hasCache) return cachePath;

        if(path.extname(input).toLowerCase() === '.jxl')
            await runDjxl([input,cachePath,'--quiet']);
        else
            await sharp(input).png(PNG_OPTIONS).toFile(cachePath);

        return cachePath;
    };

    /** 转换为 WEBP
     * 无条件转换, 不做格式判断
     * djxl 不支持 webp 输出, jxl 需先解码为 png 再交 sharp 编码
     */
    static transcode2webp = async (input: string) => {
        const {cachePath,hasCache} = await MediaCache.ensureCache('transcode2webp','.webp',input);
        if (hasCache) return cachePath;

        const image = path.extname(input).toLowerCase() === '.jxl'
            ? sharp(await runDjxl([input,'-','--output_format=png','--quiet']))
            : sharp(input);
        await image.webp(WEBP_OPTIONS).toFile(cachePath);

        return cachePath;
    };
}

export type  InjectData = Partial<{
    /** 将消息格式化为md格式 */
    markdownFormat:(text:string)=>string;
}>;
class _InjectTool implements Required<InjectData> {
    inject = (data:InjectData)=>{
        Object.assign(this,data);
    }
    markdownFormat = (v:string)=>v;
}
/**注入工具 */
export const InjectTool = new _InjectTool();