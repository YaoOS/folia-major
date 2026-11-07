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
import { usePlaybackStore } from '../stores/usePlaybackStore';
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
        const ffmpegStatus = await electron.getPreciseFfmpegStatus().catch(() => null);
        if (!ffmpegStatus?.available) {
            setExportState({ ...idleVideoExportState(), status: 'error', presetId: preset.id, error: t('export.preciseFfmpegMissing') });
            return;
        }

        const knownDuration = Number.isFinite(duration) && duration > 0 ? duration : audioElement.duration;
        // 时长还不知道就没有帧数，渲出来会是 0 秒的空文件——先让音频加载完。
        if (!Number.isFinite(knownDuration) || knownDuration <= 0) {
            setExportState({ ...idleVideoExportState(), status: 'error', presetId: preset.id, error: t('export.preciseDurationUnknown') });
            return;
        }
        const plan = buildPreciseExportPlan(preset, knownDuration);
        const saveResult = await electron.chooseVideoExportPath(
            `${(currentSong as SongResult).name?.trim() || 'folia-export'}-${preset.width}x${preset.height}-precise`,
            'mp4',
            'MP4 Video',
        );
        if (saveResult.canceled || !saveResult.filePath) {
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
            setExportState({ ...idleVideoExportState(), status: 'error', presetId: preset.id, error: t('export.preciseDiskSpaceLow') });
            return;
        }

        // 逐帧渲染：一帧一张 JPEG 落盘，结束后由完整版 ffmpeg 按固定帧率编码。
        // 慢是慢，但每帧都是渲染完的整帧——不经过录屏，掉帧无从发生。
        const framesSession = await electron.openPreciseExportFramesDir();
        const framesDir = framesSession.dir;
        framesDirRef.current = framesDir;
        let removeCursorGuard: (() => void) | null = null;
        let escapeExitListener: ((event: KeyboardEvent) => void) | null = null;
        let clickThroughBeforeRecording: boolean | null = null;
        let audioTempPath: string | null = null;
        let uiRestored = false;
        // 渲染结束（或取消）就立刻把界面还给用户：合成可能要跑几分钟，不能一直锁着。
        const restoreUi = () => {
            if (uiRestored) return;
            uiRestored = true;
            if (escapeExitListener) {
                window.removeEventListener('keydown', escapeExitListener, true);
            }
            setIsPlayerChromeHidden(false);
            setIsVideoExportRecording(false);
            removeCursorGuard?.();
            if (clickThroughBeforeRecording === false) {
                void electron?.setMainWindowClickThroughEnabled(false).catch(() => {});
            }
        };
        const previousPlaybackRate = audioElement.playbackRate;
        const wasPaused = audioElement.paused;
        const previousTime = audioElement.currentTime;
        const previousLoop = audioElement.loop;

        runningRef.current = true;
        cancelRequestedRef.current = false;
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
            clickThroughBeforeRecording = await electron.getMainWindowClickThroughEnabled().catch(() => false);
            if (!clickThroughBeforeRecording) {
                await electron.setMainWindowClickThroughEnabled(true).catch(() => {});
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
                }
            };
            window.addEventListener('keydown', escapeExitListener, true);
            setIsVideoExportRecording(true);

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
            if (wav) {
                // 44 字节 WAV 头 → 16bit 单声道样本。
                const sampleCount = Math.floor((wav.byteLength - 44) / 2);
                if (sampleCount > 0) {
                    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
                    const samples = new Float32Array(sampleCount);
                    for (let i = 0; i < sampleCount; i += 1) {
                        samples[i] = view.getInt16(44 + i * 2, true) / 32768;
                    }
                    spectrum = new OfflineAudioSpectrum(samples, { sampleRate: 44100 });
                }
            }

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
            const settleFrames = () => new Promise<void>(resolve => {
                let settled = false;
                const done = () => {
                    if (settled) return;
                    settled = true;
                    resolve();
                };
                let remaining = 3;
                const tick = () => {
                    remaining -= 1;
                    if (remaining <= 0) done();
                    else requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
                window.setTimeout(done, 2000);
            });

            setExportState(prev => ({ ...prev, status: 'recording', countdown: null }));

            for (let frameIndex = 0; frameIndex < totalFrames && !cancelRequestedRef.current; frameIndex += 1) {
                const frameTimeSec = frameIndex / plan.fps;
                writeSpectrumAt(frameTimeSec);
                audioElement.currentTime = frameTimeSec;
                currentTime.set(frameTimeSec);
                lyricCurrentTime.set(frameTimeSec);
                if (document.visibilityState !== 'visible') {
                    throw new Error(t('export.preciseCaptureHidden'));
                }
                await settleFrames();
                if (!cancelRequestedRef.current) {
                    // 主进程截图：这一刻窗口表面就是这一帧的完整渲染结果。
                    await electron.capturePreciseExportFrame({
                        dir: framesDir,
                        index: frameIndex,
                        width: preset.width,
                        height: preset.height,
                    });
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
            await electron.removePreciseExportFramesDir(framesDir).catch(() => {});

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
            audioElement.playbackRate = previousPlaybackRate;
            audioElement.muted = false;
            audioElement.loop = previousLoop;
            if (wasPaused) {
                audioElement.pause();
                audioElement.currentTime = previousTime;
                currentTime.set(previousTime);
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
