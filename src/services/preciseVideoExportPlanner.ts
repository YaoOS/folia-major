// src/services/preciseVideoExportPlanner.ts
// 「精确录制」的计划与可用性判定。
//
// 实时录制在这类集显上会被可视化器挤爆（实测 1920×1080 下 8fps）。精确录制换一种方式：
// 播放以 SLOW_RATIO 倍速慢放（渲染每帧拿到 SLOW_RATIO 倍的墙钟时间，不再掉帧），
// MediaRecorder 只录无声视频；结束后由主进程的完整版 ffmpeg 把画面提速回 1×
// （setpts=fps），再与原始音源（音质零损失）合成 H.264 MP4。
//
// 应用自带的 ffmpeg 是音频裁剪版（只有 flac/wav muxer），编不了视频，所以完整版
// ffmpeg 是否可用决定了这个功能显不显示。

import type { SongResult } from '../types';
import type { VideoExportPreset } from '../types/videoExport';

/** 慢放倍率：0.25 = 播放速度是正常的四分之一，渲染每帧有 4 倍墙钟预算。 */
export const PRECISE_EXPORT_SLOW_RATIO = 0.25;

/** 成片帧率：慢录的帧在 ffmpeg 里被重采样到这个恒定帧率。 */
export const PRECISE_EXPORT_TARGET_FPS = 60;

/** 慢放采集时编码器按这个帧率收帧（实际帧间隔 = 1 / (fps × ratio)）。 */
export const PRECISE_EXPORT_CAPTURE_FPS = Math.round(PRECISE_EXPORT_TARGET_FPS * PRECISE_EXPORT_SLOW_RATIO);

export type PreciseExportPlan = {
    preset: VideoExportPreset;
    /** 成片时长（秒）＝歌曲时长；采集时长是它的 1 / ratio。 */
    durationSec: number;
    /** 慢放采集需要的墙钟时长（秒）。 */
    captureWallSec: number;
    fps: number;
    slowRatio: number;
};

export const buildPreciseExportPlan = (
    preset: VideoExportPreset,
    durationSec: number,
): PreciseExportPlan => {
    const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
    return {
        preset,
        durationSec: safeDuration,
        captureWallSec: safeDuration / PRECISE_EXPORT_SLOW_RATIO,
        fps: PRECISE_EXPORT_TARGET_FPS,
        slowRatio: PRECISE_EXPORT_SLOW_RATIO,
    };
};

/** 给 ffmpeg 的参数：无声慢速视频 + 原始音源 → 1× 速 H.264 MP4。纯函数，主进程单测共用。 */
export const buildPreciseExportFfmpegArgs = (options: {
    videoInput: string;
    audioInput: string | null;
    outputPath: string;
    fps: number;
    slowRatio: number;
    videoBitrate: string;
}) => {
    const { videoInput, audioInput, outputPath, fps, slowRatio, videoBitrate } = options;
    const args = [
        '-hide_banner', '-nostdin', '-y',
        '-i', videoInput,
    ];
    if (audioInput) {
        args.push('-i', audioInput);
    }
    args.push(
        '-filter:v', `setpts=${slowRatio}*PTS,fps=${fps}`,
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', '18',
        '-b:v', videoBitrate,
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
    );
    if (audioInput) {
        // 音轨直接 copy：音质与原始音源完全一致（不支持 copy 的容器再退回重编码由调用方处理）。
        args.push('-map', '0:v:0', '-map', '1:a:0?', '-c:a', 'copy');
    } else {
        args.push('-map', '0:v:0', '-an');
    }
    args.push(outputPath);
    return args;
};

/** 采集用的编码参数：无声、按慢放帧率收帧，码率按成片帧率给足。 */
export const buildPreciseCaptureRecorderOptions = (preset: VideoExportPreset, fps: number): MediaRecorderOptions => {
    const pixelCount = preset.width * preset.height;
    const videoBitsPerSecond = pixelCount >= 3_600_000 ? 50_000_000
        : pixelCount >= 1_900_000 ? 28_000_000
        : 14_000_000;
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
        ? 'video/webm;codecs=vp9'
        : 'video/webm;codecs=vp8';
    return { mimeType, videoBitsPerSecond };
};

/** 成片默认文件名（与实时录制一致，加 precise 区分）。 */
export const buildPreciseExportFileName = (song: SongResult, preset: VideoExportPreset) => {
    const title = song.name?.trim() || 'folia-export';
    return `${title}-${preset.width}x${preset.height}-precise.mp4`;
};

/** 按像素数给 ffmpeg 的 -b:v（与实时录制同档）。 */
export const resolvePreciseVideoBitrate = (preset: VideoExportPreset) => {
    const pixelCount = preset.width * preset.height;
    if (pixelCount >= 3_600_000) return '50M';
    if (pixelCount >= 1_900_000) return '28M';
    return '14M';
};
