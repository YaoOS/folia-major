// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
    advanceOfflineAnimationClock,
    startOfflineAnimationClock,
    stopOfflineAnimationClock,
} from '../../../src/utils/offlineAnimationClock';

// 渲染录制时的动画时钟：一帧视频只让动画走 16.67ms，这样 0.28s 的歌词过渡在成片里
// 会是 17 帧的渐变，而不是被渲染耗时压成两三帧。

const FRAME_MS = 1000 / 60;

describe('offlineAnimationClock', () => {
    afterEach(() => {
        stopOfflineAnimationClock();
    });

    it('freezes performance.now and advances one video frame per call', () => {
        startOfflineAnimationClock();
        const frozen = performance.now();

        expect(performance.now()).toBe(frozen);

        advanceOfflineAnimationClock();
        expect(performance.now()).toBeCloseTo(frozen + FRAME_MS, 6);

        advanceOfflineAnimationClock(100);
        expect(performance.now()).toBeCloseTo(frozen + FRAME_MS + 100, 6);
    });

    it('keeps the frozen time when started twice', () => {
        startOfflineAnimationClock();
        advanceOfflineAnimationClock();
        const advanced = performance.now();

        startOfflineAnimationClock();
        expect(performance.now()).toBe(advanced);
    });

    it('restores the real clock on stop', () => {
        const realBefore = performance.now();
        startOfflineAnimationClock();
        advanceOfflineAnimationClock(5000);
        stopOfflineAnimationClock();

        const real = performance.now();
        expect(real).toBeGreaterThanOrEqual(realBefore);
        expect(real).toBeLessThan(realBefore + 5000);

        // 停下之后不再受 advance 影响。
        const after = performance.now();
        advanceOfflineAnimationClock(5000);
        expect(performance.now()).toBeGreaterThanOrEqual(after);
    });
});
