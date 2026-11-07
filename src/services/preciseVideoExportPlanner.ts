// src/services/preciseVideoExportPlanner.ts
// 「渲染录制」的计划与合成参数。
//
// 不录屏：播放保持暂停，按成片帧率一帧一帧往前推，每帧渲染完成后由主进程把窗口表面截成
// 一张 PNG；全部帧落盘后，完整版 ffmpeg 按恒定帧率把帧序列编码成 H.264，再拼上原始音源
// （音质零损失）。慢，但每一帧都是完整渲染出来的整帧，掉帧无从发生。
//
// 应用自带的 ffmpeg 是音频裁剪版（只有 flac/wav muxer），编不了视频，所以完整版
// ffmpeg 是否可用决定了这个功能显不显示。

import type { VideoExportPreset } from '../types/videoExport';

/** 成片帧率。逐帧渲染不受渲染耗时影响，恒定输出这个帧率。 */
export const PRECISE_EXPORT_TARGET_FPS = 60;

export type PreciseExportPlan = {
    preset: VideoExportPreset;
    /** 成片时长（秒）＝歌曲时长。 */
    durationSec: number;
    fps: number;
    /** 需要渲染的帧数；最后一帧落在 durationSec - 1/fps 附近。 */
    totalFrames: number;
};

export const buildPreciseExportPlan = (
    preset: VideoExportPreset,
    durationSec: number,
): PreciseExportPlan => {
    const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
    return {
        preset,
        durationSec: safeDuration,
        fps: PRECISE_EXPORT_TARGET_FPS,
        totalFrames: Math.max(1, Math.round(safeDuration * PRECISE_EXPORT_TARGET_FPS)),
    };
};

/** 按像素数给 ffmpeg 的 -b:v：帧序列编码用 CRF 为主，这个只是码率上限。 */
export const resolvePreciseVideoBitrate = (preset: VideoExportPreset) => {
    const pixelCount = preset.width * preset.height;
    if (pixelCount >= 3_600_000) return '50M';
    if (pixelCount >= 1_900_000) return '28M';
    return '14M';
};

/**
 * 逐帧渲染的合成参数：`frame-%06d.png` 序列按固定帧率喂给 ffmpeg，再拼上原始音源。
 * 每帧都是完整渲染出来的，不需要再重采样时间戳。帧号从 0 开始。
 */
export const buildFrameSequenceFfmpegArgs = (options: {
    framesPattern: string;
    audioInput: string | null;
    outputPath: string;
    fps: number;
    videoBitrate: string;
}) => {
    const { framesPattern, audioInput, outputPath, fps, videoBitrate } = options;
    const args = [
        '-hide_banner', '-nostdin', '-y',
        '-framerate', String(fps),
        // 帧号从 frame-000000.png 开始；显式钉住，别依赖 image2 demuxer 的默认值。
        '-start_number', '0',
        '-i', framesPattern,
    ];
    if (audioInput) {
        args.push('-i', audioInput);
    }
    args.push(
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', '18',
        '-b:v', videoBitrate,
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        '-map', '0:v:0',
    );
    if (audioInput) {
        // 音轨直接 copy：与原始音源逐位一致；-shortest 让成片长度对齐较短的视频轨。
        args.push('-map', '1:a:0?', '-c:a', 'copy', '-shortest');
    }
    args.push(outputPath);
    return args;
};
