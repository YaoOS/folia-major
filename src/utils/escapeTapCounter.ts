// src/utils/escapeTapCounter.ts
// 「连按 N 次 Esc」的手势计数。录制时整窗点击穿透、没有任何按钮，键盘是唯一的出口，
// 所以这里只管计数与时间窗，不做任何副作用，方便单测把边界压住。

export type EscapeTapCounterOptions = {
    /** 需要连按几次才算命中。 */
    requiredTaps: number;
    /** 相邻两次之间的最长间隔；超过就重新从 1 计数。 */
    windowMs: number;
    /** 取当前时间，测试注入用。 */
    now?: () => number;
};

export type EscapeTapCounter = {
    /** 记一次 Esc，返回这一下之后是否命中。 */
    tap: () => boolean;
    /** 当前累计次数，仅用于调试与测试。 */
    count: () => number;
    reset: () => void;
};

export const createEscapeTapCounter = ({
    requiredTaps,
    windowMs,
    now = Date.now,
}: EscapeTapCounterOptions): EscapeTapCounter => {
    const target = Math.max(1, Math.floor(requiredTaps));
    let taps = 0;
    let lastTapAt = 0;

    const reset = () => {
        taps = 0;
        lastTapAt = 0;
    };

    return {
        tap: () => {
            const current = now();
            // 第一次、或离上一次按太久：从头开始数。
            taps = taps === 0 || current - lastTapAt > windowMs ? 1 : taps + 1;
            lastTapAt = current;
            if (taps >= target) {
                reset();
                return true;
            }
            return false;
        },
        count: () => taps,
        reset,
    };
};
