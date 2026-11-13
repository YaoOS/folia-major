// src/hooks/usePreciseVideoExport.ts
// 「渲染录制」：离线逐帧渲染。播放保持暂停，按 60fps 一步步推进 audio.currentTime、写入该时刻
// 的离线频谱（与实时 AnalyserNode 同参数预计算），等这一帧渲染并提交后，由主进程把它截成 JPEG；
// 结束后完整版 ffmpeg 按 60fps 把帧序列编码成 H.264 并拼上原始音源。
// 慢（一帧几十到几百毫秒），但每一帧都是完整渲染的整帧——不经过录屏，掉帧无从发生；
// 音频与原始音源逐位一致。

import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { SongResult } from '../types';
import type { VideoExportPreset, VideoExportState } from '../types/videoExport';
import { idleVideoExportState } from '../types/videoExport';
import { useTranslation } from 'react-i18next';
import { selectDisplayLyrics, setCurrentLineIndex, usePlaybackStore } from '../stores/usePlaybackStore';
import { useLyricSettingsStore } from '../stores/useLyricSettingsStore';
import { useAppChromeStore } from '../stores/useAppChromeStore';
import { setIsPanelOpen } from '../stores/useAppViewStore';
import {
    installVideoExportCursorGuard,
    wait,
    waitForExportViewport,
} from '../services/electronVideoExport';
import { createEscapeTapCounter } from '../utils/escapeTapCounter';
import { buildPreciseExportPlan } from '../services/preciseVideoExportPlanner';
import { OfflineAudioSpectrum } from '../services/offlineAudioSpectrum';
import { audioBands, audioPower, currentTime, lyricCurrentTime } from '../stores/motionSignals';
import { offlineRenderCapture } from '../stores/offlineRenderCapture';
import { advanceOfflineAnimationClock, startOfflineAnimationClock, stopOfflineAnimationClock } from '../utils/offlineAnimationClock';
import { readIncomingLyricClock } from '../components/app/playback/bridges/incomingLyricClock';
import { omni } from '../services/onlineMusic/omni';
import { setStatusMessage } from '../stores/useStatusMessageStore';

const COUNTDOWN_SECONDS = 3;
const ESCAPE_TAPS_TO_EXIT = 3;
const ESCAPE_TAP_WINDOW_MS = 900;

/** 在线音源取回原始音频字节（本地文件直接从 audio 元素拿不到字节，走同一入口）。 */
const fetchAudioBytes = async (audioElement: HTMLAudioElement): Promise<ArrayBuffer | null> => {
    const src = audioElement.currentSrc || audioElement.src;
    if (!src) return null;
    try {
        const response = await fetch(src);
        if (!response.ok) return null;
        const sizeHeader = Number(response.headers.get('content-length') || 0);
        // 超过 200MB 的音源不做内存中转（无损整轨专辑镜像会到这个量级）。
        if (sizeHeader > 200 * 1024 * 1024) return null;
        return await response.arrayBuffer();
    } catch {
        return null;
    }
};

/** WAV 头不是固定 44 字节（ffmpeg 常写 78 字节的 LIST 块）：按 chunk 找 data 起点。 */
const findWavDataOffset = (bytes: Uint8Array): number => {
    const readTag = (offset: number) => String.fromCharCode(
        bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0,
    );
    if (bytes.byteLength < 12 || readTag(0) !== 'RIFF') return 44;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 12;
    while (offset + 8 <= bytes.byteLength) {
        const id = readTag(offset);
        const size = view.getUint32(offset + 4, true);
        if (id === 'data') return offset + 8;
        offset += 8 + size + (size % 2);
    }
    return 44;
};

export const usePreciseVideoExport = ({
    isElectronWindow,
    audioRef,
    navigateToPlayer,
    pausePlayback,
    resumePlayback,
}: {
    isElectronWindow: boolean;
    audioRef: RefObject<HTMLAudioElement | null>;
    navigateToPlayer: () => void;
    pausePlayback: () => void;
    resumePlayback: () => Promise<void>;
}) => {
    const { t } = useTranslation();
    const currentSong = usePlaybackStore(state => state.currentSong);
    const duration = usePlaybackStore(state => state.duration);
    const setIsPlayerChromeHidden = useAppChromeStore(state => state.setIsPlayerChromeHidden);
    const setIsVideoExportRecording = useAppChromeStore(state => state.setIsVideoExportRecording);

    const [exportState, setExportState] = useState<VideoExportState>(idleVideoExportState);
    const [ffmpegAvailable, setFfmpegAvailable] = useState<boolean | null>(null);
    const framesDirRef = useRef<string | null>(null);
    const cancelRequestedRef = useRef(false);
    const runningRef = useRef(false);

    // 完整版 ffmpeg 是否可用（决定按钮显隐）。失败不重试缓存：主进程那边失败不缓存。
    useEffect(() => {
        if (!isElectronWindow || !window.electron?.getPreciseFfmpegStatus) {
            setFfmpegAvailable(null);
            return;
        }
        let active = true;
        void window.electron.getPreciseFfmpegStatus().then(status => {
            if (active) setFfmpegAvailable(Boolean(status?.available));
        }).catch(() => {
            if (active) setFfmpegAvailable(false);
        });
        return () => { active = false; };
    }, [isElectronWindow]);

    // 取消只是举起旗子：逐帧循环在下一帧开头看到它就收手，已渲染的帧目录随后清掉。
    const stopActiveExport = useCallback((discard: boolean) => {
        cancelRequestedRef.current = discard;
    }, []);

    const startPreciseExport = useCallback(async (preset: VideoExportPreset) => {
        const electron = window.electron;
        if (
            !isElectronWindow
            || runningRef.current
            || !electron?.openPreciseExportFramesDir
            || !electron?.capturePreciseExportFrame
            || !electron?.composePreciseExportFrames
        ) {
            return;
        }

        const audioElement = audioRef.current;
        if (!audioElement || !currentSong) {
            setExportState({ ...idleVideoExportState(), status: 'error', presetId: preset.id, error: t('export.noRecordableContent') });
            return;
        }
        // 先占位再 await：保存对话框、磁盘检查、ffmpeg 探测都要几百毫秒，
        // 期间再点一次会并发进入，第二次的清旗标和收尾会把第一次的渲染搅乱。
        runningRef.current = true;
        const ffmpegStatus = await electron.getPreciseFfmpegStatus().catch(() => null);
        if (!ffmpegStatus?.available) {
            runningRef.current = false;
            setExportState({ ...idleVideoExportState(), status: 'error', presetId: preset.id, error: t('export.preciseFfmpegMissing') });
            return;
        }

        const knownDuration = Number.isFinite(duration) && duration > 0 ? duration : audioElement.duration;
        // 时长还不知道就没有帧数，渲出来会是 0 秒的空文件——先让音频加载完。
        if (!Number.isFinite(knownDuration) || knownDuration <= 0) {
            runningRef.current = false;
            setExportState({ ...idleVideoExportState(), status: 'error', presetId: preset.id, error: t('export.preciseDurationUnknown') });
            return;
        }
        const plan = buildPreciseExportPlan(preset, knownDuration);
        // 保存框的 IPC 也会 reject（窗口被关掉、主进程异常）：漏了 catch 就永远走不到下面的
        // 清旗标，按钮自此一直 disabled 且没有任何提示。
        const saveResult = await electron.chooseVideoExportPath(
            `${(currentSong as SongResult).name?.trim() || 'folia-export'}-${preset.width}x${preset.height}-precise`,
            'mp4',
            'MP4 Video',
        ).catch(() => null);
        if (!saveResult || saveResult.canceled || !saveResult.filePath) {
            runningRef.current = false;
            setExportState(idleVideoExportState());
            return;
        }
        const outputPath = saveResult.filePath.endsWith('.mp4') ? saveResult.filePath : `${saveResult.filePath}.mp4`;

        // 帧序列按张落盘：上万帧的 1080p 能吃掉几个 GB，先问主进程临时盘够不够。
        const space = await electron.ensurePreciseExportSpace({
            width: preset.width,
            height: preset.height,
            frames: plan.totalFrames,
        }).catch(() => null);
        if (space && !space.ok) {
            runningRef.current = false;
            setExportState({ ...idleVideoExportState(), status: 'error', presetId: preset.id, error: t('export.preciseDiskSpaceLow') });
            return;
        }

        // 逐帧渲染：一帧一张 JPEG 落盘，结束后由完整版 ffmpeg 按固定帧率编码。
        // 慢是慢，但每帧都是渲染完的整帧——不经过录屏，掉帧无从发生。
        // 帧目录建不出来就立刻收手：占位在上面，漏了这里会让按钮永久 disabled。
        const framesSession = await electron.openPreciseExportFramesDir().catch(() => null);
        if (!framesSession?.dir) {
            runningRef.current = false;
            setExportState({ ...idleVideoExportState(), status: 'error', presetId: preset.id, error: t('export.recorderUnknownError') });
            return;
        }
        const framesDir = framesSession.dir;
        framesDirRef.current = framesDir;
        let removeCursorGuard: (() => void) | null = null;
        let escapeExitListener: ((event: KeyboardEvent) => void) | null = null;
        // 是我们自己开的穿透才由我们自己关：读不到原状态时也按「我们开的」处理，
        // 否则一旦 IPC 失败，导出结束后整窗穿透，鼠标点哪都没反应，只能重启。
        let clickThroughEnabledByUs = false;
        let audioTempPath: string | null = null;
        let uiRestored = false;
        let composing = false;
        // 逐帧阶段结束就立刻把界面还给用户：合成可能要跑几分钟，不能一直锁着。
        // 但 Esc 监听要留到合成结束——合成同样能停（主进程 abort ffmpeg）。
        const restoreUi = () => {
            if (uiRestored) return;
            uiRestored = true;
            // 让位的旗标必须在把界面还回去的同一刻释放：之后画面又归实时桥接管。
            offlineRenderCapture.frameDriving = false;
            offlineRenderCapture.setActive(false);
            stopOfflineAnimationClock();
            setIsPlayerChromeHidden(false);
            setIsVideoExportRecording(false);
            removeCursorGuard?.();
            if (clickThroughEnabledByUs) {
                void electron?.setMainWindowClickThroughEnabled(false).catch(() => {});
            }
            // 几何也一起还回去：合成要跑几分钟，不能让人对着一个 4K 尺寸的窗口干等。
            void electron?.restoreVideoExportWindow().catch(() => {});
        };
        const previousPlaybackRate = audioElement.playbackRate;
        const wasPaused = audioElement.paused;
        const previousTime = audioElement.currentTime;
        const previousLoop = audioElement.loop;
        const previousMuted = audioElement.muted;

        cancelRequestedRef.current = false;
        // 任务栏进度是渲染期唯一的对外指示（屏幕上 chrome 全隐藏）。窗口关掉后 invoke 会 reject，
        // 所以一律吞掉，别把 unhandled rejection 留给主进程。
        const reportProgress = (value: number) => {
            void Promise.resolve(electron.reportPreciseExportProgress?.(value)).catch(() => {});
        };
        try {
            setExportState({
                status: 'preparing',
                presetId: preset.id,
                progress: 0,
                elapsed: 0,
                duration: plan.durationSec,
                countdown: null,
                filePath: outputPath,
                error: null,
            });

            navigateToPlayer();
            setIsPanelOpen(false);
            setIsPlayerChromeHidden(true);
            // 读不到就当作「原来没开」并记成我们开的：宁可结束时多关一次，
            // 也不能出现「结束时以为用户本来开着、于是不关」而整窗穿透没人收。
            const clickThroughWasOn = await electron.getMainWindowClickThroughEnabled().catch(() => null);
            if (clickThroughWasOn !== true) {
                await electron.setMainWindowClickThroughEnabled(true).catch(() => {});
                clickThroughEnabledByUs = true;
            }
            removeCursorGuard = installVideoExportCursorGuard();
            const escapeCounter = createEscapeTapCounter({ requiredTaps: ESCAPE_TAPS_TO_EXIT, windowMs: ESCAPE_TAP_WINDOW_MS });
            escapeExitListener = (event: KeyboardEvent) => {
                if (event.key !== 'Escape') {
                    escapeCounter.reset();
                    return;
                }
                if (escapeCounter.tap()) {
                    stopActiveExport(true);
                    if (composing) void electron.cancelPreciseCompose().catch(() => {});
                }
            };
            window.addEventListener('keydown', escapeExitListener, true);
            setIsVideoExportRecording(true);

            // 先让位，再暂停：背景在「暂停」那一刻起就交给渲染循环，
            // 否则它会按暂停停掉自己的 rAF 循环，等真正开渲时没有人再把它叫醒。
            // 实时桥接（频谱/歌词/进度）此时还正常写，只有逐帧驱动真正开始时才让位。
            offlineRenderCapture.setActive(true);
            pausePlayback();
            audioElement.pause();
            audioElement.loop = false;
            audioElement.currentTime = 0;
            currentTime.set(0);

            const prepareWindow = async () => {
                const prepared = await electron.prepareVideoExportWindow({ width: preset.width, height: preset.height, dpr: window.devicePixelRatio });
                if (prepared === false || !prepared.success) {
                    throw new Error(t('export.windowResizeFailed'));
                }
            };
            await prepareWindow();
            if (!await waitForExportViewport(preset)) {
                await prepareWindow();
                await waitForExportViewport(preset);
            }
            // ---- 离线频谱：可视化器的音频响应在逐帧步进时也用真实数据 ----
            // 用原始音源解码出的 WAV 预计算每个时间点的频谱（与实时 AnalyserNode 同参数）。
            // 拿不到原始音源就没有音轨、可视化器也不会动——与其悄悄出一部哑片，不如当场报错。
            let spectrum: OfflineAudioSpectrum | null = null;
            const audioBytes = await fetchAudioBytes(audioElement).catch(() => null);
            if (!audioBytes || audioBytes.byteLength === 0) {
                throw new Error(t('export.preciseAudioUnavailable'));
            }
            const audioTemp = await electron.writePreciseExportAudioTemp(`audio-${Date.now()}.bin`, audioBytes);
            audioTempPath = audioTemp.path;
            const wav = await electron.decodePreciseExportAudioWav(audioTempPath).catch(() => null);
            // 解不出样本就没有频谱：可视化器整场不动，出来的是一部「有声音但画面是死的」影片。
            // 这种片子不该被当成成功，宁可当场停。
            const dataOffset = wav ? findWavDataOffset(wav) : 0;
            const sampleCount = wav ? Math.max(0, Math.floor((wav.byteLength - dataOffset) / 2)) : 0;
            if (!wav || sampleCount === 0) {
                throw new Error(t('export.preciseAudioUnavailable'));
            }
            // 按 data chunk 找起点（头长度不固定），再按 16bit 单声道读样本。
            const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
            const samples = new Float32Array(sampleCount);
            for (let i = 0; i < sampleCount; i += 1) {
                samples[i] = view.getInt16(dataOffset + i * 2, true) / 32768;
            }
            spectrum = new OfflineAudioSpectrum(samples, { sampleRate: 44100 });

            reportProgress(2);
            for (let remaining = COUNTDOWN_SECONDS; remaining > 0; remaining -= 1) {
                setExportState(prev => ({ ...prev, status: 'countdown', countdown: remaining }));
                await wait(1000);
                if (cancelRequestedRef.current) {
                    throw new Error(t('export.recordingCancelled'));
                }
            }

            // ---- 逐帧渲染：每一帧不限时，渲染稳了才截图 ----
            // 可视化器跟 audio.currentTime / audioBands 对齐：每帧步进 currentTime、写入该时刻
            // 的离线频谱，等三个 rAF（等 Pixi 把这一帧画完且合成器提交），再让主进程把这一帧
            // 截成 JPEG。录出来的每一帧都是完整渲染的整帧。音频保持静音暂停——播放根本没在跑。
            audioElement.muted = true;
            // 从这一帧起，时钟与频段由本循环独占：实时桥接让位，否则两边逐帧互相覆盖，
            // 录出来的频谱会来回闪、歌词会在两行之间跳。（背景的让位在暂停前就立好了，
            // 这里的旗标只管实时桥接——准备阶段的界面还得正常显示。）
            // 动画时间也归渲染循环：真实时间下一帧要走 80–300ms，歌词过渡会被压缩成两三帧。
            offlineRenderCapture.frameDriving = true;
            startOfflineAnimationClock();
            const totalFrames = plan.totalFrames;
            const writeSpectrumAt = (timeSec: number) => {
                const frame = spectrum?.at(timeSec);
                if (!frame) return;
                audioBands.spectrum?.set(frame);
                // 与 usePlaybackVisualizerBridge 同样的频段能量映射（bin 宽 ≈ 21.5Hz）。
                const getEnergy = (minHz: number, maxHz: number) => {
                    const start = Math.floor(minHz / 21.5);
                    const end = Math.floor(maxHz / 21.5);
                    let sum = 0;
                    for (let index = start; index <= end && index < frame.length; index += 1) {
                        sum += frame[index];
                    }
                    const count = Math.max(1, Math.min(end, frame.length - 1) - start + 1);
                    return sum / count;
                };
                const process = (value: number, boost = 2) => Math.pow(value / 255, boost) * 255;
                const bass = getEnergy(20, 150);
                const lowMid = getEnergy(150, 400);
                const mid = getEnergy(400, 1200);
                const vocal = getEnergy(1000, 3500);
                const treble = getEnergy(3500, 12000);
                audioPower.set(process((bass + lowMid) / 2, 3));
                audioBands.bass.set(process(bass, 1.8));
                audioBands.lowMid.set(process(lowMid, 2));
                audioBands.mid.set(process(mid, 2));
                audioBands.vocal.set(process(vocal, 1.5));
                audioBands.treble.set(process(treble, 2));
            };

            // 等 3 个 rAF（Pixi 画完 + 合成器提交），但 rAF 在窗口不可见时会停摆，
            // 所以卡 2 秒就放行；窗口不可见时 capturePage 只会拿到空图，那才真的该停。
            // 返回值说明这一帧到底画没画出来：没画出来时调用方要把动画时间退回去。
            const settleFrames = () => new Promise<boolean>(resolve => {
                let settled = false;
                let painted = false;
                const done = () => {
                    if (settled) return;
                    settled = true;
                    resolve(painted);
                };
                let remaining = 3;
                const tick = () => {
                    remaining -= 1;
                    if (remaining <= 0) {
                        painted = true;
                        done();
                    } else {
                        requestAnimationFrame(tick);
                    }
                };
                requestAnimationFrame(tick);
                window.setTimeout(done, 2000);
            });

            // capturePage 卡住时主进程不会回话，finally 就永远不会跑；超时把这一帧判死，
            // 让渲染循环走正常的失败路径（还原时钟、解锁按钮）。
            const withCaptureTimeout = <T,>(work: Promise<T>, ms: number, what: string) => Promise.race<T>([
                work,
                new Promise<never>((_, reject) => {
                    window.setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
                }),
            ]);

            setExportState(prev => ({ ...prev, status: 'recording', countdown: null }));

            // 窗口不可见就等着（最多 10 分钟），期间 Esc 仍可取消。
            const waitForWindowVisible = async () => {
                const deadline = Date.now() + 10 * 60 * 1000;
                while (document.visibilityState !== 'visible') {
                    if (cancelRequestedRef.current) return false;
                    // 最小化的窗口收不到键盘事件，但 Esc 之外还有取消按钮/托盘可以置旗标，
                    // 这里必须继续轮询，否则它就是个只能等技术性超时的死循环。
                    if (Date.now() > deadline) return false;
                    await wait(500);
                }
                return true;
            };

            // 渲染期唯一的歌词写入者。偏移量与片段起点必须和实时桥接完全一致：
            // 少写 offset 会让成片的歌词整体偏移掉用户按曲校正的量，少写 clipStart 会让
            // 预览片段从歌曲开头算起（画面对得上，歌词差一整段）。
            const lyricOffsetMs = usePlaybackStore.getState().lyricTimelineOffsetMs
                + useLyricSettingsStore.getState().globalLyricTimelineOffsetMs;
            const lyricLines = selectDisplayLyrics(usePlaybackStore.getState());
            const clipStartSec = omni.previewClipStartMsOfAudioSource(audioElement.currentSrc || '') / 1000;
            let renderedLineIndex = -1;

            for (let frameIndex = 0; frameIndex < totalFrames && !cancelRequestedRef.current; frameIndex += 1) {
                const frameTimeSec = frameIndex / plan.fps;
                writeSpectrumAt(frameTimeSec);
                audioElement.currentTime = frameTimeSec;
                currentTime.set(frameTimeSec);
                // 行号只在变化时写：每帧都 set 会把 React 拖进每帧一次的重渲染。
                const lyricClock = readIncomingLyricClock(frameTimeSec + clipStartSec, lyricOffsetMs, lyricLines?.lines);
                lyricCurrentTime.set(lyricClock.lyricTimeSec);
                if (lyricClock.lineIndex !== renderedLineIndex) {
                    renderedLineIndex = lyricClock.lineIndex;
                    setCurrentLineIndex(lyricClock.lineIndex);
                }
                // 窗口被遮住时 capturePage 只会拿到空图或上一帧，所以先等它重新可见；
                // alt-tab 一下不该让半小时的渲染整场作废。
                if (document.visibilityState !== 'visible') {
                    const visible = await waitForWindowVisible();
                    if (!visible) {
                        if (cancelRequestedRef.current) break;
                        throw new Error(t('export.preciseCaptureHidden'));
                    }
                }
                // 推进动画时间要放在这一帧的 rAF 之前：framer/Pixi 在这一拍里把过渡画到
                // 「视频里的这一刻」，截下来的才是正常速度的画面。
                advanceOfflineAnimationClock();
                const painted = await settleFrames();
                if (!painted) {
                    // rAF 停摆（窗口被完全遮住）时这一帧没有任何新画面，动画时间却已经前进；
                    // 退回去，否则这一帧的过渡进度被静默吃掉。
                    advanceOfflineAnimationClock(-1000 / 60);
                }
                if (!cancelRequestedRef.current) {
                    // 主进程截图：这一刻窗口表面就是这一帧的完整渲染结果。
                    await withCaptureTimeout(electron.capturePreciseExportFrame({
                        dir: framesDir,
                        index: frameIndex,
                        width: preset.width,
                        height: preset.height,
                    }), 20000, 'capturePage');
                }
                // 每 500 帧复查一次临时盘：4K 长片能在中途把盘写满，
                // 等合成时才报错等于白跑一场。
                if (frameIndex > 0 && frameIndex % 500 === 0) {
                    const remaining = totalFrames - frameIndex;
                    const room = await electron.ensurePreciseExportSpace({
                        width: preset.width,
                        height: preset.height,
                        frames: remaining,
                    }).catch(() => null);
                    if (room && !room.ok) {
                        throw new Error(t('export.preciseDiskSpaceLow'));
                    }
                }
                if (frameIndex % 15 === 0) {
                    reportProgress(plan.durationSec > 0 ? Math.min(1, frameTimeSec / plan.durationSec) : 0);
                }
                if (frameIndex % plan.fps === 0) {
                    setExportState(prev => ({
                        ...prev,
                        elapsed: frameTimeSec,
                        progress: plan.durationSec > 0 ? Math.min(1, frameTimeSec / plan.durationSec) : 0,
                    }));
                }
            }
            if (cancelRequestedRef.current) {
                setExportState(idleVideoExportState());
                return;
            }

            // ---- 合成阶段：帧序列按 60fps 编码，再拼上原始音轨 ----
            // 界面先还回去（点击穿透、chrome、光标都恢复），合成在后台跑，用户能看见进度条。
            restoreUi();
            composing = true;
            reportProgress(2);
            setExportState(prev => ({ ...prev, status: 'finalizing', progress: 1 }));
            // 主进程负责拼 ffmpeg 参数（copy → aac → 无声三级兜底），这里只给语义。
            const composed = await electron.composePreciseExportFrames({
                framesDir,
                audioInput: audioTempPath,
                outputPath,
                fps: plan.fps,
                width: preset.width,
                height: preset.height,
                durationSec: plan.durationSec,
            });
            // 取消可能踩在「controller 还没建起来」的那几百毫秒里：主进程会记住这次取消
            // 并 abort，这里必须复查，否则用户按了三次 Esc 却拿到成品和被祝贺。
            if (cancelRequestedRef.current) {
                throw new Error(t('export.recordingCancelled'));
            }
            const framesRemoved = await electron.removePreciseExportFramesDir(framesDir).catch(() => false);
            // 删成功才清引用：删除失败的话 finally 还会再试一次，不然就是永久孤儿。
            if (framesRemoved) framesDirRef.current = null;
            composing = false;

            setExportState({
                ...idleVideoExportState(),
                status: 'done',
                presetId: preset.id,
                progress: 1,
                elapsed: plan.durationSec,
                duration: plan.durationSec,
                filePath: outputPath,
                error: null,
            });
            // 成片路径只在这条 toast 里露一次：录完不问一句，用户不知道文件去了哪儿。
            const fileName = outputPath.split(/[\\/]/).pop() || outputPath;
            // 音轨连 aac 都编不进去时主进程会退成无声，这种「成了但是哑的」必须说出来。
            if (composed && composed.audioUsed === false) {
                setStatusMessage({ type: 'info', text: t('export.preciseNoAudioTrack', { file: fileName }), durationMs: 12000 });
            } else {
                setStatusMessage({ type: 'success', text: t('export.preciseDone', { file: fileName }), durationMs: 8000 });
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            setExportState({
                ...idleVideoExportState(),
                status: cancelRequestedRef.current ? 'idle' : 'error',
                presetId: preset.id,
                error: cancelRequestedRef.current ? null : message,
            });
            // 渲染会自己锁掉界面，失败原因只能靠 toast 说，否则用户只看到界面恢复了却什么都没有。
            if (!cancelRequestedRef.current) {
                setStatusMessage({ type: 'error', text: message, durationMs: 10000 });
            }
        } finally {
            restoreUi();
            if (escapeExitListener) {
                window.removeEventListener('keydown', escapeExitListener, true);
            }
            void Promise.resolve(electron?.reportPreciseExportProgress?.(-1)).catch(() => {});
            audioElement.playbackRate = previousPlaybackRate;
            audioElement.muted = previousMuted;
            audioElement.loop = previousLoop;
            audioElement.currentTime = previousTime;
            currentTime.set(previousTime);
            if (wasPaused) {
                audioElement.pause();
            } else {
                // 进来时在播就接着播：逐帧渲染把它按下去了，不还原等于结束了还在原地停着。
                void resumePlayback().catch(() => {});
            }
            if (framesDirRef.current) {
                void electron?.removePreciseExportFramesDir(framesDirRef.current).catch(() => {});
                framesDirRef.current = null;
            }
            if (audioTempPath) {
                void electron?.removePreciseExportAudioTemp(audioTempPath).catch(() => {});
                audioTempPath = null;
            }
            void electron?.restoreVideoExportWindow();
            runningRef.current = false;
            cancelRequestedRef.current = false;
        }
    }, [audioRef, currentSong, duration, isElectronWindow, navigateToPlayer, pausePlayback, resumePlayback, setIsPanelOpen, setIsPlayerChromeHidden, setIsVideoExportRecording, stopActiveExport, t]);

    // 完成后 3s / 出错后 4s 自动回 idle（与实时录制一致）。
    useEffect(() => {
        if (exportState.status === 'done') {
            const timer = window.setTimeout(() => {
                setExportState(prev => prev.status === 'done' ? idleVideoExportState() : prev);
            }, 3000);
            return () => window.clearTimeout(timer);
        }
        if (exportState.status === 'error') {
            const timer = window.setTimeout(() => {
                setExportState(prev => prev.status === 'error' ? idleVideoExportState() : prev);
            }, 4000);
            return () => window.clearTimeout(timer);
        }
        return undefined;
    }, [exportState.status]);

    useEffect(() => () => {
        stopActiveExport(true);
    }, [stopActiveExport]);

    return {
        preciseExportState: exportState,
        startPreciseExport,
        preciseFfmpegAvailable: ffmpegAvailable === true,
        isPreciseRecording: exportState.status === 'preparing'
            || exportState.status === 'countdown'
            || exportState.status === 'recording'
            || exportState.status === 'finalizing',
    };
};
