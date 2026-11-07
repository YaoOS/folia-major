// src/services/offlineAudioSpectrum.ts
// 离线逐帧渲染时的频谱供给。
//
// 实时路径上可视化器读的是 AnalyserNode（getByteFrequencyData，fftSize 2048，
// smoothing 0.6，bin 宽≈21.5Hz，见 usePlaybackVisualizerBridge / usePlaybackAudioBridge）。
// 离线逐帧没有在播的音频，这里用完整版 ffmpeg 把整首歌解码成 WAV，再用与实时路径一致的
// 短时傅里叶重建每个时间点的频谱——可视化器的音频响应（鼓点、频段能量）与实时播放一致。
//
// FFT 由 Język 主进程侧不参与：这里在渲染层用自带的 radix-2 实现逐 bin 重建，纯函数可单测。

export type OfflineSpectrumFrame = Uint8Array<ArrayBuffer>;

export type OfflineSpectrumOptions = {
    /** 短时窗样本数；与实时 AnalyserNode 的 fftSize 一致。 */
    fftSize?: number;
    /** 与 AnalyserNode 的 smoothingTimeConstant 一致。 */
    smoothing?: number;
    /** 采样率（WAV 头里读，这里由调用方传入）。 */
    sampleRate: number;
};

/** Hann 窗 + 实数 radix-2 FFT，返回每个 bin 的幅值（0..1，未做 dB 映射）。 */
export const computeMagnitudeSpectrum = (windowSamples: Float32Array): Float32Array => {
    const n = windowSamples.length;
    if (n === 0 || (n & (n - 1)) !== 0) {
        throw new Error(`FFT size must be a power of two, got ${n}`);
    }
    // Hann 窗（AnalyserNode 的默认窗）。
    const windowed = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
        windowed[i] = windowSamples[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
    }
    // 就地 radix-2（实输入按复数跑）：先按位反转重排，再蝶形迭代。
    // 整首歌一次性预计算，这个复杂度（n log n）完全够用。
    const re = Float64Array.from(windowed);
    const im = new Float64Array(n);
    // 位反转重排：迭代 Cooley-Tukey 的标准前置步骤。
    for (let i = 1, j = 0; i < n; i += 1) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            const swapRe = re[i];
            re[i] = re[j];
            re[j] = swapRe;
            const swapIm = im[i];
            im[i] = im[j];
            im[j] = swapIm;
        }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const half = len >> 1;
        const step = n / len;
        for (let i = 0; i < n; i += len) {
            for (let j = 0; j < half; j += 1) {
                const angle = (-2 * Math.PI * j * step) / n;
                const cos = Math.cos(angle);
                const sin = Math.sin(angle);
                const evenIndex = i + j;
                const oddIndex = evenIndex + half;
                const tRe = re[oddIndex] * cos - im[oddIndex] * sin;
                const tIm = re[oddIndex] * sin + im[oddIndex] * cos;
                re[oddIndex] = re[evenIndex] - tRe;
                im[oddIndex] = im[evenIndex] - tIm;
                re[evenIndex] += tRe;
                im[evenIndex] += tIm;
            }
        }
    }
    const bins = n / 2;
    const magnitudes = new Float32Array(bins);
    for (let i = 0; i < bins; i += 1) {
        magnitudes[i] = Math.hypot(re[i], im[i]) / (n / 2);
    }
    return magnitudes;
};

/** AnalyserNode 的 dB 映射：minDecibels -100、maxDecibels -30、Uint8 输出。 */
const magnitudeToByte = (magnitude: number, reference: number) => {
    if (magnitude <= 0) return 0;
    const db = 20 * Math.log10(magnitude / (reference || 1));
    const normalized = Math.min(1, Math.max(0, (db + 100) / 70));
    return Math.round(normalized * 255);
};

export class OfflineAudioSpectrum {
    private readonly frames: OfflineSpectrumFrame[] = [];

    private readonly timesSec: number[] = [];

    private readonly samples: Float32Array;

    private readonly fftSize: number;

    private readonly sampleRate: number;

    private readonly smoothing: number;

    private readonly stepSec: number;

    private readonly reference: number;

    private previous: Uint8Array;

    constructor(samples: Float32Array, options: OfflineSpectrumOptions) {
        const fftSize = options.fftSize ?? 2048;
        this.samples = samples;
        this.fftSize = fftSize;
        this.sampleRate = options.sampleRate;
        this.smoothing = options.smoothing ?? 0.6;
        this.stepSec = fftSize / this.sampleRate / 2; // 50% 重叠的帧距，比逐帧密又不至于太稀
        this.previous = new Uint8Array(fftSize / 2);
        // 逐个比而不是 Math.max(...slice)：一千万样本展开成实参会直接把调用栈打爆
        // （V8 大约 12 万实参就 RangeError），而这里要扫的正是整首歌的前 30 秒。
        const scanLength = Math.min(samples.length, Math.floor(this.sampleRate * 30));
        let peak = 0;
        for (let i = 0; i < scanLength; i += 1) {
            const magnitude = Math.abs(samples[i]);
            if (magnitude > peak) peak = magnitude;
        }
        this.reference = Math.max(1e-6, peak / 2);
    }

    get frameCount() {
        // 算术算，不靠已经算过多少帧：惰性计算的进度不该改变「这首歌有多少帧」。
        if (this.samples.length < this.fftSize) return 0;
        return Math.floor((this.samples.length - this.fftSize) / (this.fftSize / 2)) + 1;
    }

    /**
     * 惰性逐帧计算到 index（含）。
     * 渲染是按时间单调推进的，所以每次只补算一帧：一首歌一万帧的 FFT 摊到一万个渲染帧里，
     * 不会在倒计时那一下卡住主线程几百毫秒。平滑依赖上一帧，而补算顺序与全量预算完全一致。
     */
    private computeUpTo(index: number) {
        const lastIndex = this.frameCount - 1;
        const target = Math.min(index, lastIndex);
        while (this.frames.length <= target) {
            const start = this.frames.length * (this.fftSize / 2);
            const windowSamples = this.samples.subarray(start, start + this.fftSize);
            const magnitudes = computeMagnitudeSpectrum(windowSamples);
            const raw = new Uint8Array(magnitudes.length);
            for (let i = 0; i < magnitudes.length; i += 1) {
                raw[i] = magnitudeToByte(magnitudes[i], this.reference);
            }
            // 与 AnalyserNode 相同的指数平滑：smoothed = s*prev + (1-s)*raw。
            const smoothed = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i += 1) {
                smoothed[i] = Math.round(this.smoothing * this.previous[i] + (1 - this.smoothing) * raw[i]);
            }
            this.previous = smoothed;
            this.frames.push(smoothed);
            this.timesSec.push(start / this.sampleRate);
        }
    }

    /** 离时间点最近的一帧（时间超出末尾时给最后一帧，前奏前给第一帧）。 */
    at(timeSec: number): OfflineSpectrumFrame | null {
        const lastIndex = this.frameCount - 1;
        if (lastIndex < 0) return null;
        const clamped = Math.min(Math.max(timeSec, 0), this.timesSecLast());
        const index = Math.min(lastIndex, Math.max(0, Math.round(clamped / this.stepSec)));
        this.computeUpTo(index);
        return this.frames[index];
    }

    private timesSecLast() {
        return (this.frameCount - 1) * this.stepSec;
    }
}
