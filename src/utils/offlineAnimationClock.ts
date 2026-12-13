// src/utils/offlineAnimationClock.ts
// 渲染录制用的虚拟时钟：把 performance.now 换成「每渲一帧走 16.67ms」的假时间。
//
// 逐帧渲染时，渲一帧要 80–300ms 真实时间，而视频里只过了 16.67ms。framer-motion 的
// 歌词过渡（0.28–0.45s）和自研可视化器的动画都按 performance.now 推进，于是成片里过渡
// 只有两三帧、一闪而过。这里让动画时间和视频时间一比一：时间只在渲染循环里手推。
//
// 原件不能存在模块作用域里：HMR 或分包让本模块被求值两次时，新实例会把握着冻结时间的
// 函数当成「原件」存下来，之后就再也没人能把真实时钟装回去。所以原件放在 window 上。

const FRAME_MS = 1000 / 60;

type ClockSlot = {
    /** 真正的 performance.now，只在第一次求值时取一次。 */
    realNow: () => number;
    virtualNowMs: number;
};

const SLOT_KEY = '__foliaOfflineAnimationClock';
const PATCH_MARK = '__foliaOfflineAnimationClockVirtual';

const readSlot = (): ClockSlot => {
    const holder = window as unknown as Record<string, ClockSlot | undefined>;
    let slot = holder[SLOT_KEY];
    if (!slot) {
        slot = { realNow: performance.now.bind(performance), virtualNowMs: 0 };
        holder[SLOT_KEY] = slot;
    }
    return slot;
};

const isPatched = () => Boolean((performance.now as unknown as Record<string, unknown>)[PATCH_MARK]);

/** 未被换成虚拟时钟的真实时间；超时、预算、统计这类判据要用它。 */
export const realNow = () => readSlot().realNow();

/** 进入渲染录制：冻结动画时间，之后由渲染循环逐帧推进。 */
export const startOfflineAnimationClock = () => {
    if (isPatched()) return;
    const slot = readSlot();
    slot.virtualNowMs = slot.realNow();
    const virtual = Object.assign(() => slot.virtualNowMs, { [PATCH_MARK]: true });
    // now 在 Performance.prototype 上，实例可扩展：盖一个自有属性就能接管。
    Object.defineProperty(performance, 'now', { value: virtual, configurable: true, writable: true });
};

/** 推进一帧动画时间：一帧视频 = 16.67ms 动画时间。 */
export const advanceOfflineAnimationClock = (frameMs: number = FRAME_MS) => {
    if (!isPatched()) return;
    readSlot().virtualNowMs += frameMs;
};

/** 退出渲染录制：删掉补丁，把原型上的真实实现还给页面。 */
export const stopOfflineAnimationClock = () => {
    if (!isPatched()) return;
    Reflect.deleteProperty(performance, 'now');
};
