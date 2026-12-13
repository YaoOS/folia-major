// src/stores/offlineRenderCapture.ts
//
// 渲染录制期间的两个让位旗标。
//
// `active`：画面与动画时钟归渲染循环独占。渲染录制会暂停播放元素，而背景层把「暂停」当作
// 「停止自己的 rAF 循环」；旗标置位后背景无视暂停继续按帧推进，并且必须能被叫醒——它停掉
// 循环时没人再排下一帧，只翻旗标不会让它重新开跑。所以这里带一个订阅唤醒通道。
//
// `frameDriving`：逐帧驱动已经开始，实时桥接必须停写。usePlaybackVisualizerBridge 的 rAF
// 循环也在写 currentTime / lyricCurrentTime / audioBands，与渲染器逐帧写入互相覆盖，屏幕上
// 的频谱会在真实值和待机呼吸之间来回闪、歌词会在两行之间跳。这个旗标比 `active` 晚立：
// 保存对话框、磁盘检查、拉音源解码、倒计时期间播放器还要正常显示，只有真正开录才让位。
//
// 两个都只放进程内旗标：读写都发生在每帧循环里，不能进 React state。

type WakeListener = () => void;

const wakeListeners = new Set<WakeListener>();

export const offlineRenderCapture = {
    /** 画面与动画时钟归渲染循环独占（背景层在暂停时也要继续画）。 */
    active: false,
    /** 逐帧驱动已开始，实时桥接停写（频谱、歌词读头交给渲染器）。 */
    frameDriving: false,

    /** 翻转 `active` 并叫醒所有已停摆的背景循环。 */
    setActive(value: boolean) {
        if (offlineRenderCapture.active === value) return;
        offlineRenderCapture.active = value;
        for (const listener of [...wakeListeners]) {
            listener();
        }
    },

    /** 订阅 `active` 翻转；返回退订函数。背景在暂停态会停掉 rAF，靠这个通道被重新唤醒。 */
    subscribe(listener: WakeListener) {
        wakeListeners.add(listener);
        return () => {
            wakeListeners.delete(listener);
        };
    },
};
