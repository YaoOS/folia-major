// src/stores/offlineRenderCapture.ts
//
// 渲染录制期间的让位旗标。
//
// 逐帧离线渲染自己按帧写 currentTime / lyricCurrentTime / audioBands，而
// usePlaybackVisualizerBridge 的 rAF 循环也在写同一批 motion 信号：录制时播放元素是暂停的，
// 它每帧写「待机呼吸」并把频谱清空，与渲染器写入的真实频谱逐帧互相覆盖，屏幕上的频谱就会在
// 两种状态之间来回闪；它挂在 seeked 上的暂停同步还会改写歌词读头，让歌词在两行之间跳。
//
// 只放一个进程内旗标：读写都发生在每帧循环里，不能进 React state。

export const offlineRenderCapture = { active: false };
