import { describe, expect, it } from 'vitest';
import {
    PRECISE_EXPORT_TARGET_FPS,
    buildPreciseExportPlan,
} from '../../../src/services/preciseVideoExportPlanner';

// test/unit/services/preciseVideoExportPlanner.test.ts
// 渲染录制的帧计划：一帧对一帧，60fps。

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

    it('never plans fewer than one frame', () => {
        const plan = buildPreciseExportPlan(preset, Number.NaN);
        expect(plan.durationSec).toBe(0);
        // 至少一帧，合成时不会因为空序列直接失败。
        expect(plan.totalFrames).toBe(1);
    });
});
