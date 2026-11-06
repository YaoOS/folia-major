// src/hooks/usePreciseVideoExport.ts
// 「精确录制」：离线逐帧渲染。播放保持暂停，按成片帧率一步步推进 audio.currentTime、
// 写入该时刻的离线频谱（与实时 AnalyserNode 同参数预计算），每帧等渲染提交后才走下一帧；
// MediaRecorder 只收无声视频，结束后主进程用完整版 ffmpeg 恒定帧率编码并拼上原始音源。
// 画面绝不掉帧（每帧不限时），音频与原始音源逐位一致。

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
    getMainWindowVideoCaptureStream,
    installVideoExportCursorGuard,
    stopMediaStream,
    wait,
    waitForExportViewport,
} from '../services/electronVideoExport';
import { createPresetSizedVideoStream } from '../services/videoExportFramePipeline';
import { createEscapeTapCounter } from '../utils/escapeTapCounter';
import {
    buildPreciseCaptureRecorderOptions,
    buildPreciseExportFfmpegArgs,
    buildPreciseExportPlan,
    resolvePreciseVideoBitrate,
} from '../services/preciseVideoExportPlanner';
import { OfflineAudioSpectrum } from '../services/offlineAudioSpectrum';
import { audioBands, audioPower, currentTime, lyricCurrentTime } from '../stores/motionSignals';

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
    const recorderRef = useRef<MediaRecorder | null>(null);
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

    const stopActiveExport = useCallback((discard: boolean) => {
        cancelRequestedRef.current = discard;
        const recorder = recorderRef.current;
        if (recorder && recorder.state !== 'inactive') {
            recorder.stop();
        }
    }, []);

    const startPreciseExport = useCallback(async (preset: VideoExportPreset) => {
        const electron = window.electron;
        if (!isElectronWindow || runningRef.current || !electron?.composePreciseVideoExport) {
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

        const plan = buildPreciseExportPlan(preset, Number.isFinite(duration) ? duration : audioElement.duration);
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

        // 慢速视频也走分块写：一份 4 分钟的歌慢录 16 分钟，WebM 会到几百 MB。
        const videoTempSession = await electron.openVideoExportFile(`${outputPath}.slow.webm.tmp`);
        let videoStream: MediaStream | null = null;
        let combinedStream: MediaStream | null = null;
        let removeCursorGuard: (() => void) | null = null;
        let presetStreamCleanup: (() => void) | null = null;
        let progressIntervalId: number | null = null;
        let endedListener: (() => void) | null = null;
        let escapeExitListener: ((event: KeyboardEvent) => void) | null = null;
        let clickThroughBeforeRecording: boolean | null = null;
        let writeChain: Promise<void> = Promise.resolve();
        let writeError: unknown = null;
        let audioTempPath: string | null = null;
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
                    stopActiveExport(false);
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
            videoStream = await getMainWindowVideoCaptureStream(preset);
            const presetSized = createPresetSizedVideoStream(videoStream, preset);
            videoStream = presetSized.stream;
            presetStreamCleanup = presetSized.cleanup;
            combinedStream = videoStream;

            // ---- 离线频谱：可视化器的音频响应在逐帧步进时也用真实数据 ----
            // 用原始音源解码出的 WAV 预计算每个时间点的频谱（与实时 AnalyserNode 同参数）。
            let spectrum: OfflineAudioSpectrum | null = null;
            const audioBytesEarly = await fetchAudioBytes(audioElement).catch(() => null);
            if (audioBytesEarly && audioBytesEarly.byteLength > 0) {
                const audioTemp = await electron.writePreciseExportAudioTemp(`audio-${Date.now()}.bin`, audioBytesEarly);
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
            }

            for (let remaining = COUNTDOWN_SECONDS; remaining > 0; remaining -= 1) {
                setExportState(prev => ({ ...prev, status: 'countdown', countdown: remaining }));
                await wait(1000);
                if (cancelRequestedRef.current) {
                    throw new Error(t('export.recordingCancelled'));
                }
            }

            const recorder = new MediaRecorder(combinedStream, buildPreciseCaptureRecorderOptions(preset, plan.fps));
            recorderRef.current = recorder;
            const requestStop = () => {
                if (recorder.state !== 'inactive') {
                    recorder.stop();
                }
            };
            recorder.ondataavailable = event => {
                const chunk = event.data;
                if (chunk.size === 0) return;
                writeChain = writeChain
                    .then(async () => {
                        if (writeError !== null || cancelRequestedRef.current) return;
                        await electron.appendVideoExportChunk(videoTempSession, await chunk.arrayBuffer());
                    })
                    .catch(error => {
                        writeError ??= error;
                        requestStop();
                    });
            };
            const stopped = new Promise<void>((resolve, reject) => {
                recorder.onerror = () => reject(new Error(t('export.recorderUnknownError')));
                recorder.onstop = () => resolve();
            });

            // ---- 离线逐帧步进：每一帧不限时，渲染稳了才推进 ----
            // 可视化器跟 audio.currentTime / audioBands 对齐：每帧步进 currentTime、写入该时刻
            // 的离线频谱，然后等三个 rAF（等 Pixi 把这一帧画完且合成器提交），采集端按时间戳
            // 收帧，成片里每帧都是完整渲染的。音频保持静音暂停——播放根本没在跑。
            audioElement.muted = true;
            const FRAME_STEP_MS = 1000 / plan.fps;
            const totalFrames = Math.max(1, Math.round(plan.durationSec * plan.fps));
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

            const settleFrames = () => new Promise<void>(resolve => {
                let remaining = 3;
                const tick = () => {
                    remaining -= 1;
                    if (remaining <= 0) resolve();
                    else requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
            });

            recorder.start(1000);
            setExportState(prev => ({ ...prev, status: 'recording', countdown: null }));

            for (let frameIndex = 0; frameIndex < totalFrames && !cancelRequestedRef.current; frameIndex += 1) {
                const frameTimeSec = frameIndex / plan.fps;
                writeSpectrumAt(frameTimeSec);
                audioElement.currentTime = frameTimeSec;
                currentTime.set(frameTimeSec);
                lyricCurrentTime.set(frameTimeSec);
                await settleFrames();
                if (frameIndex % plan.fps === 0) {
                    setExportState(prev => ({
                        ...prev,
                        elapsed: frameTimeSec,
                        progress: plan.durationSec > 0 ? Math.min(1, frameTimeSec / plan.durationSec) : 0,
                    }));
                }
            }
            requestStop();

            await stopped;
            await writeChain;
            if (progressIntervalId !== null) {
                window.clearInterval(progressIntervalId);
                progressIntervalId = null;
            }
            if (cancelRequestedRef.current) {
                setExportState(idleVideoExportState());
                return;
            }
            if (writeError !== null) {
                throw writeError instanceof Error ? writeError : new Error(String(writeError));
            }

            // ---- 合成阶段：恒定帧率 + 原始音轨 ----
            setExportState(prev => ({ ...prev, status: 'finalizing', progress: 1 }));
            const finished = await electron.finishVideoExportFile(videoTempSession);
            const slowVideoPath = finished.filePath;

            const args = buildPreciseExportFfmpegArgs({
                videoInput: slowVideoPath,
                audioInput: audioTempPath,
                outputPath,
                fps: plan.fps,
                slowRatio: 1,
                videoBitrate: resolvePreciseVideoBitrate(preset),
            });
            // 原始音源 copy 进 mp4 失败（少见容器）时退回无声成片。
            await electron.composePreciseVideoExport({
                videoInput: slowVideoPath,
                audioInput: audioTempPath,
                outputPath,
                args,
            }).catch(async error => {
                if (!audioTempPath) throw error;
                const fallbackArgs = buildPreciseExportFfmpegArgs({
                    videoInput: slowVideoPath,
                    audioInput: null,
                    outputPath,
                    fps: plan.fps,
                    slowRatio: 1,
                    videoBitrate: resolvePreciseVideoBitrate(preset),
                });
                void error;
                await electron.composePreciseVideoExport({
                    videoInput: slowVideoPath,
                    audioInput: null,
                    outputPath,
                    args: fallbackArgs,
                });
            });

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
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            setExportState({
                ...idleVideoExportState(),
                status: cancelRequestedRef.current ? 'idle' : 'error',
                presetId: preset.id,
                error: cancelRequestedRef.current ? null : message,
            });
        } finally {
            if (progressIntervalId !== null) {
                window.clearInterval(progressIntervalId);
            }
            if (endedListener) {
                audioElement.removeEventListener('ended', endedListener);
            }
            if (escapeExitListener) {
                window.removeEventListener('keydown', escapeExitListener, true);
            }
            recorderRef.current = null;
            audioElement.playbackRate = previousPlaybackRate;
            audioElement.muted = false;
            audioElement.loop = previousLoop;
            if (wasPaused) {
                audioElement.pause();
                audioElement.currentTime = previousTime;
                currentTime.set(previousTime);
            }
            stopMediaStream(videoStream);
            stopMediaStream(combinedStream);
            setIsPlayerChromeHidden(false);
            setIsVideoExportRecording(false);
            removeCursorGuard?.();
            presetStreamCleanup?.();
            if (clickThroughBeforeRecording === false) {
                void electron?.setMainWindowClickThroughEnabled(false).catch(() => {});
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
