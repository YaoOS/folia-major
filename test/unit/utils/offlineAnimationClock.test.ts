// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    advanceOfflineAnimationClock,
    realNow,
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

    it('restores the prototype method on stop', () => {
        const realBefore = performance.now();
        startOfflineAnimationClock();
        advanceOfflineAnimationClock(5000);

        stopOfflineAnimationClock();

        // 补丁是自有属性，删掉之后看到的必须是原型上的真实实现。
        expect(Object.prototype.hasOwnProperty.call(performance, 'now')).toBe(false);
        expect(performance.now).toBe(Object.getPrototypeOf(performance).now);

        const real = performance.now();
        expect(real).toBeGreaterThanOrEqual(realBefore);
        expect(real).toBeLessThan(realBefore + 5000);

        advanceOfflineAnimationClock(5000);
        expect(performance.now()).toBeGreaterThanOrEqual(real);
    });

    it('re-anchors on a fresh start after stop', async () => {
        startOfflineAnimationClock();
        advanceOfflineAnimationClock(60 * 60 * 1000);
        stopOfflineAnimationClock();

        await new Promise(resolve => window.setTimeout(resolve, 20));

        const realBefore = performance.now();
        startOfflineAnimationClock();
        expect(performance.now()).toBeGreaterThanOrEqual(realBefore);
        expect(performance.now()).toBeLessThan(realBefore + 1000);
    });

    it('survives a second module instance handing over the frozen clock', async () => {
        // HMR 或分包会让这个模块被求值两次：新实例必须能从 window 上取回真正的原件，
        // 否则 stop 会把冻结的函数装回去，时间永久停住。
        startOfflineAnimationClock();
        const frozen = performance.now();
        advanceOfflineAnimationClock();

        vi.resetModules();
        const second = await import('../../../src/utils/offlineAnimationClock');

        expect(second.realNow()).toBeGreaterThan(frozen);
        second.stopOfflineAnimationClock();

        expect(Object.prototype.hasOwnProperty.call(performance, 'now')).toBe(false);
        expect(performance.now).toBe(Object.getPrototypeOf(performance).now);
    });

    it('reports the real time even while the clock is frozen', async () => {
        startOfflineAnimationClock();
        const frozen = performance.now();
        advanceOfflineAnimationClock(1000);

        // 冻结的是动画时间；超时与预算用的 realNow 必须继续前进。
        const first = realNow();
        await new Promise(resolve => window.setTimeout(resolve, 20));
        const second = realNow();

        expect(first).toBeGreaterThan(frozen);
        expect(second).toBeGreaterThan(first);
        expect(performance.now()).toBe(frozen + 1000);
    });
});
