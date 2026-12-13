// src/types/neteaseUnblock.ts
// Renderer-facing status of the desktop built-in NetEase audio source (UnblockNeteaseMusic).

export interface NeteaseAudioUnblockStatus {
    /** 设置开关（持久化在主进程的 electron-store 里，默认打开）。 */
    enabled: boolean;
    /** 内置音源可用：UNM 包能加载出来。它是懒加载的，没取过址时也算可用。 */
    available: boolean;
    /** 本次运行替换掉的播放地址数量。 */
    replacements: number;
    /** 本次运行里所有音源都没有这首歌的次数（正常结果，不是错误）。 */
    misses: number;
    /** 本次运行内置音源本身出问题的次数：依赖加载失败、取址超时。 */
    failures: number;
    /** 最近一次成功的音源名（kugou / bodian / migu / ...）。 */
    lastSource: string | null;
    /** 最近一次成功替换的时间戳（毫秒）。 */
    lastReplacementAt: number | null;
    /** 最近一次失败的原因，只用于诊断展示。 */
    lastError: string | null;
}
