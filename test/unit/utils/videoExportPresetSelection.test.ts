import { describe, expect, it } from 'vitest';
import {
    VIDEO_EXPORT_PRESET_VALUES_STORAGE_KEY,
    parseStoredVideoExportPresetValues,
    readDesktopVideoExportPreset,
    resolveDesktopVideoExportPreset,
} from '../../../src/utils/videoExportPresetSelection';
import { DEFAULT_VIDEO_EXPORT_PRESET_ID } from '../../../src/types/videoExport';

// test/unit/utils/videoExportPresetSelection.test.ts
// 一键录制挑预设：有存的自定义尺寸就用它，否则回默认 1080p 横屏。

const storageOf = (value: string | null): Pick<Storage, 'getItem'> => ({
    getItem: (key: string) => (key === VIDEO_EXPORT_PRESET_VALUES_STORAGE_KEY ? value : null),
});

describe('desktop video export preset selection', () => {
    it('uses the saved custom size when the remote panel stored one', () => {
        const stored = JSON.stringify([
            { width: 1280, height: 720 },
            { width: 2560, height: 1440 },
            { width: 1080, height: 1920 },
        ]);

        const preset = readDesktopVideoExportPreset(storageOf(stored));
        expect(preset.id).toBe(DEFAULT_VIDEO_EXPORT_PRESET_ID);
        expect(preset).toMatchObject({ width: 2560, height: 1440, orientation: 'landscape' });
    });

    it('falls back to the default preset when nothing is stored', () => {
        const preset = readDesktopVideoExportPreset(storageOf(null));
        expect(preset).toMatchObject({ width: 1920, height: 1080 });
    });

    it('falls back to the default preset when the stored value is not usable', () => {
        expect(parseStoredVideoExportPresetValues('not json')).toEqual(parseStoredVideoExportPresetValues(null));
        expect(parseStoredVideoExportPresetValues('{"width":1}')).toEqual(parseStoredVideoExportPresetValues(null));
        expect(readDesktopVideoExportPreset(storageOf('[]')).width).toBe(1920);
    });

    it('keeps the default id even if the caller passes junk entries', () => {
        const preset = resolveDesktopVideoExportPreset([{ width: 'abc' }, null, { width: 1080, height: 1920 }]);
        expect(preset.id).toBe(DEFAULT_VIDEO_EXPORT_PRESET_ID);
        expect(preset.width % 2).toBe(0);
        expect(preset.height % 2).toBe(0);
    });

    it('reads storage lazily so a missing window does not throw', () => {
        expect(readDesktopVideoExportPreset(null).width).toBe(1920);
    });
});
