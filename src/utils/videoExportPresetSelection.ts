// src/utils/videoExportPresetSelection.ts
// 桌面「一键录制」用哪一档尺寸：跟随 Remote Control 面板里存的自定义尺寸，
// 没存过或存坏了就退回默认的 1080p 横屏档。纯函数，storage 由调用方注入，方便单测。

import {
    DEFAULT_VIDEO_EXPORT_PRESET_ID,
    DEFAULT_VIDEO_EXPORT_PRESET_VALUES,
    createVideoExportPresets,
    type VideoExportPreset,
} from '../types/videoExport';

/** Remote Control 面板存自定义尺寸用的键（见 RemoteControlApp）。 */
export const VIDEO_EXPORT_PRESET_VALUES_STORAGE_KEY = 'remote_video_export_preset_values';

type PresetStorage = Pick<Storage, 'getItem'>;

/** 读出来的 JSON 只有是数组时才交出去；其余情况一律用默认尺寸。 */
export const parseStoredVideoExportPresetValues = (raw: string | null): readonly unknown[] => {
    if (!raw) return DEFAULT_VIDEO_EXPORT_PRESET_VALUES;
    try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : DEFAULT_VIDEO_EXPORT_PRESET_VALUES;
    } catch {
        return DEFAULT_VIDEO_EXPORT_PRESET_VALUES;
    }
};

/** 默认档（1080p 横屏）对应的预设；尺寸表结构变化时退回第一档。 */
export const resolveDesktopVideoExportPreset = (
    values: readonly unknown[] = DEFAULT_VIDEO_EXPORT_PRESET_VALUES,
): VideoExportPreset => {
    const presets = createVideoExportPresets(values);
    return presets.find(preset => preset.id === DEFAULT_VIDEO_EXPORT_PRESET_ID) ?? presets[0];
};

/** 从 localStorage 直接取要用的预设；没有 storage（非桌面环境）时也给默认档。 */
export const readDesktopVideoExportPreset = (storage?: PresetStorage | null): VideoExportPreset => {
    const source = storage ?? (typeof window === 'undefined' ? null : window.localStorage);
    const raw = source?.getItem(VIDEO_EXPORT_PRESET_VALUES_STORAGE_KEY) ?? null;
    return resolveDesktopVideoExportPreset(parseStoredVideoExportPresetValues(raw));
};
