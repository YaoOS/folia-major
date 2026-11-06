// src/components/panelTab/lyricTimelineOffset.ts
// 「时间轴偏移」控件的步进与输入解析：一次点击 125ms，也可以直接键入数字。
// 纯函数，组件只管渲染与本地状态；边界（范围、半成品输入、非法文本）都由单测覆盖。

/** 一次点击/一次方向键的步进。 */
export const LYRIC_TIMELINE_OFFSET_STEP_MS = 125;

/** 允许的偏移上限：一首歌的歌词对齐用不到更大的数，也顺带挡住手滑多敲的位数。 */
export const LYRIC_TIMELINE_OFFSET_LIMIT_MS = 60_000;

/** 收口所有外部赋值：取整并夹在 ±LIMIT 内，非有限值按 0 处理。 */
export const clampLyricTimelineOffset = (offsetMs: number): number => {
    if (!Number.isFinite(offsetMs)) return 0;
    const rounded = Math.round(offsetMs);
    const limit = LYRIC_TIMELINE_OFFSET_LIMIT_MS;
    return Math.max(-limit, Math.min(limit, rounded));
};

/** 按步数推进（steps 可以是负数）；结果同样会夹在范围内。 */
export const stepLyricTimelineOffset = (offsetMs: number, steps: number): number => (
    clampLyricTimelineOffset(offsetMs + steps * LYRIC_TIMELINE_OFFSET_STEP_MS)
);

export type LyricTimelineOffsetInput =
    /** 还没输完（空、只有符号），保持原值不提交。 */
    | { kind: 'pending' }
    /** 不是整数文本，忽略这一次输入。 */
    | { kind: 'invalid' }
    | { kind: 'value'; value: number };

/** 把输入框里的文本解析成可提交的偏移值。 */
export const parseLyricTimelineOffsetInput = (text: string): LyricTimelineOffsetInput => {
    const trimmed = text.trim();
    if (trimmed === '' || trimmed === '-' || trimmed === '+') return { kind: 'pending' };
    if (!/^[+-]?\d+$/.test(trimmed)) return { kind: 'invalid' };
    return { kind: 'value', value: clampLyricTimelineOffset(Number(trimmed)) };
};
