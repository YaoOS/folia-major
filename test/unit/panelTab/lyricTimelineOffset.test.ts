import { describe, expect, it } from 'vitest';
import {
    LYRIC_TIMELINE_OFFSET_LIMIT_MS,
    LYRIC_TIMELINE_OFFSET_STEP_MS,
    clampLyricTimelineOffset,
    parseLyricTimelineOffsetInput,
    stepLyricTimelineOffset,
} from '../../../src/components/panelTab/lyricTimelineOffset';

// test/unit/panelTab/lyricTimelineOffset.test.ts
// 时间轴偏移控件：一次点击 125ms，手动输入只在文本完整时才提交。

describe('lyric timeline offset', () => {
    it('steps by 125ms per click in both directions', () => {
        expect(LYRIC_TIMELINE_OFFSET_STEP_MS).toBe(125);
        expect(stepLyricTimelineOffset(0, 1)).toBe(125);
        expect(stepLyricTimelineOffset(0, -1)).toBe(-125);
        expect(stepLyricTimelineOffset(125, 1)).toBe(250);
        expect(stepLyricTimelineOffset(-125, 2)).toBe(125);
        // 从非整步的值上点一下也只走一步，不做吸附。
        expect(stepLyricTimelineOffset(10, 1)).toBe(135);
    });

    it('clamps stepped values to the allowed range', () => {
        expect(stepLyricTimelineOffset(LYRIC_TIMELINE_OFFSET_LIMIT_MS, 1)).toBe(LYRIC_TIMELINE_OFFSET_LIMIT_MS);
        expect(stepLyricTimelineOffset(-LYRIC_TIMELINE_OFFSET_LIMIT_MS, -1)).toBe(-LYRIC_TIMELINE_OFFSET_LIMIT_MS);
    });

    it('rounds and clamps whatever lands in the control', () => {
        expect(clampLyricTimelineOffset(0)).toBe(0);
        expect(clampLyricTimelineOffset(124.6)).toBe(125);
        expect(clampLyricTimelineOffset(-300)).toBe(-300);
        expect(clampLyricTimelineOffset(999999)).toBe(LYRIC_TIMELINE_OFFSET_LIMIT_MS);
        expect(clampLyricTimelineOffset(-999999)).toBe(-LYRIC_TIMELINE_OFFSET_LIMIT_MS);
        expect(clampLyricTimelineOffset(Number.NaN)).toBe(0);
        expect(clampLyricTimelineOffset(Number.POSITIVE_INFINITY)).toBe(0);
    });

    it('holds half-typed text instead of committing it', () => {
        expect(parseLyricTimelineOffsetInput('')).toEqual({ kind: 'pending' });
        expect(parseLyricTimelineOffsetInput('-')).toEqual({ kind: 'pending' });
        expect(parseLyricTimelineOffsetInput('+')).toEqual({ kind: 'pending' });
        expect(parseLyricTimelineOffsetInput('   ')).toEqual({ kind: 'pending' });
    });

    it('accepts typed integers, including signed and padded ones', () => {
        expect(parseLyricTimelineOffsetInput('125')).toEqual({ kind: 'value', value: 125 });
        expect(parseLyricTimelineOffsetInput('-250')).toEqual({ kind: 'value', value: -250 });
        expect(parseLyricTimelineOffsetInput('+80')).toEqual({ kind: 'value', value: 80 });
        expect(parseLyricTimelineOffsetInput('  -30 ')).toEqual({ kind: 'value', value: -30 });
        expect(parseLyricTimelineOffsetInput('0')).toEqual({ kind: 'value', value: 0 });
    });

    it('clamps an out-of-range typed value', () => {
        expect(parseLyricTimelineOffsetInput('99999')).toEqual({ kind: 'value', value: LYRIC_TIMELINE_OFFSET_LIMIT_MS });
        expect(parseLyricTimelineOffsetInput('-99999')).toEqual({ kind: 'value', value: -LYRIC_TIMELINE_OFFSET_LIMIT_MS });
    });

    it('rejects text that is not an integer', () => {
        expect(parseLyricTimelineOffsetInput('abc')).toEqual({ kind: 'invalid' });
        expect(parseLyricTimelineOffsetInput('12.5')).toEqual({ kind: 'invalid' });
        expect(parseLyricTimelineOffsetInput('1e3')).toEqual({ kind: 'invalid' });
        expect(parseLyricTimelineOffsetInput('12ms')).toEqual({ kind: 'invalid' });
    });
});
