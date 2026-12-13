// src/services/preciseVideoExportPlanner.ts
// 「渲染录制」的计划与合成参数。
//
// 不录屏：播放保持暂停，按成片帧率一帧一帧往前推，每帧渲染完成后由主进程把窗口表面截成
// 一张 JPEG；全部帧落盘后，完整版 ffmpeg 按恒定帧率把帧序列编码成 H.264，再拼上原始音源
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

/**
 * 合成参数不在这里：ffmpeg 的 args 由主进程 `electron/preciseVideoExport.cjs` 的
 * `buildFrameSequenceArgs` 拼（渲染层不递裸 args），那边有单独的单测。
 */
