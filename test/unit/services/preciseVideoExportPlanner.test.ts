import { describe, expect, it } from 'vitest';
import {
    PRECISE_EXPORT_TARGET_FPS,
    buildFrameSequenceFfmpegArgs,
    buildPreciseExportPlan,
    resolvePreciseVideoBitrate,
} from '../../../src/services/preciseVideoExportPlanner';

// test/unit/services/preciseVideoExportPlanner.test.ts
// 渲染录制的计划与 ffmpeg 参数：逐帧 PNG 序列按 60fps 编码，原始音轨 copy。

describe('precise export planner', () => {
    const preset = { id: 'p', label: '1080p', width: 1920, height: 1080, orientation: 'landscape' as const };

    it('plans one frame per output frame at 60fps', () => {
        expect(PRECISE_EXPORT_TARGET_FPS).toBe(60);

        const plan = buildPreciseExportPlan(preset, 240);
        expect(plan.durationSec).toBe(240);
        expect(plan.fps).toBe(60);
        // 4 分钟的歌 = 14400 帧。
        expect(plan.totalFrames).toBe(14400);
    });

    it('survives an unknown duration', () => {
        const plan = buildPreciseExportPlan(preset, Number.NaN);
        expect(plan.durationSec).toBe(0);
        // 至少一帧，合成时不会因为空序列直接失败。
        expect(plan.totalFrames).toBe(1);
    });

    it('builds ffmpeg args for a frame sequence with the original audio', () => {
        const args = buildFrameSequenceFfmpegArgs({
            framesPattern: 'C:\\temp\\frames\\frame-%06d.png',
            audioInput: 'C:\\temp\\audio.bin',
            outputPath: 'C:\\out\\song.mp4',
            fps: 60,
            videoBitrate: '28M',
        });

        expect(args[args.indexOf('-framerate') + 1]).toBe('60');
        // 帧号从 0 开始，必须显式钉住。
        expect(args[args.indexOf('-start_number') + 1]).toBe('0');
        expect(args[args.indexOf('-i') + 1]).toBe('C:\\temp\\frames\\frame-%06d.png');
        expect(args).toContain('libx264');
        // 音轨 copy：与原始音源逐位一致。
        expect(args[args.indexOf('-c:a') + 1]).toBe('copy');
        expect(args).toContain('-shortest');
        expect(args).not.toContain('-an');
        expect(args[args.length - 1]).toBe('C:\\out\\song.mp4');
    });

    it('drops the audio input entirely when the source bytes are unavailable', () => {
        const args = buildFrameSequenceFfmpegArgs({
            framesPattern: '/tmp/frames/frame-%06d.png',
            audioInput: null,
            outputPath: '/tmp/out.mp4',
            fps: 60,
            videoBitrate: '14M',
        });

        expect(args).not.toContain('-c:a');
        expect(args).not.toContain('-shortest');
        // 只有一个输入：帧序列。
        expect(args.filter((a) => a === '-i')).toHaveLength(1);
    });

    it('picks bitrate by pixel count', () => {
        expect(resolvePreciseVideoBitrate(preset)).toBe('28M');
        expect(resolvePreciseVideoBitrate({ ...preset, width: 3840, height: 2160 })).toBe('50M');
        expect(resolvePreciseVideoBitrate({ ...preset, width: 1280, height: 720 })).toBe('14M');
    });
});
