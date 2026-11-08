// src/utils/offlineAnimationClock.ts
// 渲染录制用的虚拟时钟：把 performance.now 换成「每渲一帧走 16.67ms」的假时间。
//
// 逐帧渲染时，渲一帧要 80–300ms 真实时间，而视频里只过了 16.67ms。framer-motion 的
// 歌词过渡（0.28–0.45s）和 Pixi 的动画都按真实时间推进，于是成片里过渡只有两三帧、
// 一闪而过。这里让动画时间和视频时间一比一：时间只在渲染循环里手推。

const FRAME_MS = 1000 / 60;

let realNow: (() => number) | null = null;
let virtualNowMs = 0;

/** 进入渲染录制：冻结动画时间，之后由渲染循环逐帧推进。 */
export const startOfflineAnimationClock = () => {
    if (realNow) return;
    const original = performance.now.bind(performance);
    virtualNowMs = original();
    realNow = original;
    // performance.now 挂在 prototype 上、可写：实例上盖一个同名属性就能接管。
    Object.defineProperty(performance, 'now', {
        value: () => virtualNowMs,
        configurable: true,
        writable: true,
    });
};

/** 推进一帧动画时间：一帧视频 = 16.67ms 动画时间。 */
export const advanceOfflineAnimationClock = (frameMs: number = FRAME_MS) => {
    if (!realNow) return;
    virtualNowMs += frameMs;
};

/** 退出渲染录制：把真实时钟还给页面。 */
export const stopOfflineAnimationClock = () => {
    if (!realNow) return;
    Object.defineProperty(performance, 'now', {
        value: realNow,
        configurable: true,
        writable: true,
    });
    realNow = null;
};
