import { describe, expect, it, vi } from 'vitest';
import {
    PRECISE_EXPORT_CAPTURE_FPS,
    PRECISE_EXPORT_SLOW_RATIO,
    PRECISE_EXPORT_TARGET_FPS,
    buildPreciseExportFfmpegArgs,
    buildPreciseExportPlan,
    resolvePreciseVideoBitrate,
} from '../../../src/services/preciseVideoExportPlanner';

// test/unit/services/preciseVideoExportPlanner.test.ts
// 精确录制的计划与 ffmpeg 参数：慢放采集、setpts 提速、原始音轨 copy。

describe('precise export planner', () => {
    const preset = { id: 'p', label: '1080p', width: 1920, height: 1080, orientation: 'landscape' as const };

    it('plans slow capture at a quarter speed targeting 60fps output', () => {
        expect(PRECISE_EXPORT_SLOW_RATIO).toBe(0.25);
        expect(PRECISE_EXPORT_TARGET_FPS).toBe(60);
        expect(PRECISE_EXPORT_CAPTURE_FPS).toBe(15);

        const plan = buildPreciseExportPlan(preset, 240);
        expect(plan.durationSec).toBe(240);
        // 4 分钟的歌要慢录 16 分钟。
        expect(plan.captureWallSec).toBe(960);
        expect(plan.fps).toBe(60);
    });

    it('survives an unknown duration', () => {
        const plan = buildPreciseExportPlan(preset, Number.NaN);
        expect(plan.durationSec).toBe(0);
        expect(plan.captureWallSec).toBe(0);
    });

    it('builds ffmpeg args that speed the video back up and copy the audio', () => {
        const args = buildPreciseExportFfmpegArgs({
            videoInput: 'C:\\temp\\slow.webm',
            audioInput: 'C:\\temp\\audio.bin',
            outputPath: 'C:\\out\\song.mp4',
            fps: 60,
            slowRatio: 0.25,
            videoBitrate: '28M',
        });

        expect(args).toContain('-filter:v');
        // setpts=0.25*PTS：慢录 4 倍 → 提速 4 倍。
        expect(args[args.indexOf('-filter:v') + 1]).toBe('setpts=0.25*PTS,fps=60');
        expect(args).toContain('libx264');
        // 音轨 copy：与原始音源逐位一致。
        expect(args).toContain('-c:a');
        expect(args[args.indexOf('-c:a') + 1]).toBe('copy');
        expect(args.indexOf('-an')).toBe(-1);
        expect(args[args.length - 1]).toBe('C:\\out\\song.mp4');
    });

    it('drops the audio input entirely when the source bytes are unavailable', () => {
        const args = buildPreciseExportFfmpegArgs({
            videoInput: '/tmp/slow.webm',
            audioInput: null,
            outputPath: '/tmp/out.mp4',
            fps: 60,
            slowRatio: 0.25,
            videoBitrate: '14M',
        });

        expect(args).toContain('-an');
        expect(args).not.toContain('-c:a');
    });

    it('picks bitrate by pixel count like the realtime path', () => {
        expect(resolvePreciseVideoBitrate(preset)).toBe('28M');
        expect(resolvePreciseVideoBitrate({ ...preset, width: 3840, height: 2160 })).toBe('50M');
        expect(resolvePreciseVideoBitrate({ ...preset, width: 1280, height: 720 })).toBe('14M');
    });
});

describe('precise capture recorder options', () => {
    it('prefers vp9 and falls back to vp8', async () => {
        vi.stubGlobal('MediaRecorder', class {
            static isTypeSupported(type: string) { return type.includes('vp8'); }
        });
        const { buildPreciseCaptureRecorderOptions } = await import('../../../src/services/preciseVideoExportPlanner');
        const options = buildPreciseCaptureRecorderOptions(
            { id: 'p', label: 'l', width: 1920, height: 1080, orientation: 'landscape' },
            60,
        );
        expect(options.mimeType).toBe('video/webm;codecs=vp8');
        expect(options.videoBitsPerSecond).toBe(28_000_000);
        vi.unstubAllGlobals();
    });
});
