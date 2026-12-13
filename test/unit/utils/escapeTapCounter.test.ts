import { describe, expect, it } from 'vitest';
import { createEscapeTapCounter } from '../../../src/utils/escapeTapCounter';

// test/unit/utils/escapeTapCounter.test.ts
// 录制时的「连按 3 次 Esc」出口：只有都落在时间窗内的连续三次才命中。

describe('escape tap counter', () => {
    const makeCounter = (times: number[], windowMs = 900) => {
        let index = 0;
        const clock = () => times[Math.min(index++, times.length - 1)];
        return createEscapeTapCounter({ requiredTaps: 3, windowMs, now: clock });
    };

    it('fires on the third consecutive tap inside the window', () => {
        const counter = makeCounter([1000, 1200, 1400]);
        expect(counter.tap()).toBe(false);
        expect(counter.tap()).toBe(false);
        expect(counter.tap()).toBe(true);
        // 命中后从头计数，第 4 下不算第二次命中。
        expect(counter.count()).toBe(0);
    });

    it('restarts the count when a gap is too long', () => {
        const counter = makeCounter([1000, 1500, 3000, 3100, 3200]);
        expect(counter.tap()).toBe(false);
        expect(counter.tap()).toBe(false);
        // 1500 → 3000 超过 900ms，从 1 重新数。
        expect(counter.tap()).toBe(false);
        expect(counter.tap()).toBe(false);
        expect(counter.tap()).toBe(true);
    });

    it('never fires on two taps', () => {
        const counter = makeCounter([0, 100, 200]);
        expect(counter.tap()).toBe(false);
        expect(counter.tap()).toBe(false);
        expect(counter.count()).toBe(2);
    });

    it('treats a custom target count correctly', () => {
        const counter = createEscapeTapCounter({ requiredTaps: 2, windowMs: 500, now: () => 10 });
        expect(counter.tap()).toBe(false);
        expect(counter.tap()).toBe(true);
    });

    it('resets on demand', () => {
        const counter = makeCounter([0, 10, 20]);
        counter.tap();
        counter.tap();
        counter.reset();
        expect(counter.count()).toBe(0);
        expect(counter.tap()).toBe(false);
    });
});
