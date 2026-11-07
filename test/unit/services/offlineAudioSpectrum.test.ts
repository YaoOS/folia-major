import { describe, expect, it } from 'vitest';
import { OfflineAudioSpectrum, computeMagnitudeSpectrum } from '../../../src/services/offlineAudioSpectrum';

// test/unit/services/offlineAudioSpectrum.test.ts
// 离线频谱：单频检测、帧对齐、平滑行为——逐帧渲染时的音频响应全靠它。

describe('computeMagnitudeSpectrum', () => {
    it('finds a single frequency at the right bin', () => {
        const n = 2048;
        const sampleRate = 44100;
        const freq = 1000; // bin = 1000 / (44100/2048) ≈ 46
        const samples = new Float32Array(n);
        for (let i = 0; i < n; i += 1) {
            samples[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.5;
        }
        const mags = computeMagnitudeSpectrum(samples);
        let peakBin = 0;
        for (let i = 1; i < mags.length; i += 1) {
            if (mags[i] > mags[peakBin]) peakBin = i;
        }
        const expectedBin = Math.round(freq / (sampleRate / n));
        expect(Math.abs(peakBin - expectedBin)).toBeLessThanOrEqual(1);
    });

    it('rejects non power-of-two sizes', () => {
        expect(() => computeMagnitudeSpectrum(new Float32Array(1000))).toThrow(/power of two/);
    });
});

describe('OfflineAudioSpectrum', () => {
    it('builds a full song without blowing the call stack', () => {
        // 回归：参考峰值曾经用 Math.max(...samples.slice(...))，10 秒样本就超出 V8 实参上限
        // （RangeError: Maximum call stack size exceeded），任何超过约 2.7 秒的歌都渲不出来。
        const sampleRate = 44100;
        const seconds = 10;
        const samples = new Float32Array(sampleRate * seconds);
        for (let i = 0; i < samples.length; i += 1) {
            samples[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.8;
        }

        const spectrum = new OfflineAudioSpectrum(samples, { sampleRate });
        const frame = spectrum.at(5);

        expect(frame).not.toBeNull();
        // 440Hz / 21.5Hz ≈ bin 20：能量仍应落在这附近，说明参考峰值没被算坏。
        let peakBin = 0;
        for (let i = 1; i < (frame?.length ?? 0); i += 1) {
            if ((frame?.[i] ?? 0) > (frame?.[peakBin] ?? 0)) peakBin = i;
        }
        expect(Math.abs(peakBin - 20)).toBeLessThanOrEqual(2);
    });


    const makeSamples = (seconds: number, sampleRate = 44100, freq = 440) => {
        const samples = new Float32Array(Math.round(seconds * sampleRate));
        for (let i = 0; i < samples.length; i += 1) {
            samples[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.5;
        }
        return samples;
    };

    it('produces frames spaced by the hop and looks up by time', () => {
        const spectrum = new OfflineAudioSpectrum(makeSamples(2), { sampleRate: 44100 });
        expect(spectrum.frameCount).toBeGreaterThan(40);
        const first = spectrum.at(0);
        const middle = spectrum.at(1);
        const beyond = spectrum.at(999);
        expect(first).not.toBeNull();
        expect(middle).not.toBeNull();
        // 超出范围给最后一帧，不返回 null。
        expect(beyond).not.toBeNull();
        expect(middle !== first).toBe(true);
    });

    it('returns null for empty input', () => {
        const spectrum = new OfflineAudioSpectrum(new Float32Array(0), { sampleRate: 44100 });
        expect(spectrum.frameCount).toBe(0);
        expect(spectrum.at(1)).toBeNull();
    });

    it('yields non-zero energy somewhere for a real tone', () => {
        const spectrum = new OfflineAudioSpectrum(makeSamples(1), { sampleRate: 44100 });
        const frame = spectrum.at(0.5)!;
        let total = 0;
        for (const value of frame) total += value;
        // 440Hz 的能量必须映射到非零的 bin 值。
        expect(total).toBeGreaterThan(0);
    });
});
