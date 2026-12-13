import { describe, expect, it } from 'vitest';
import { buildFrameSequenceArgs, resolveFrameSequenceAudioMode } from '../../../electron/preciseVideoExport.cjs';

// test/unit/electron/preciseVideoExportArgs.test.ts
// 主进程拼的逐帧合成参数：image2 序列 → H.264，音轨 copy → aac → 无声三级兜底。

const base = {
    audioInput: null as string | null,
    framesDir: 'C:\\Temp\\frames',
    outputPath: 'C:\\out\\song.mp4',
    fps: 60,
    width: 1920,
    height: 1080,
    durationSec: 240,
};

describe('buildFrameSequenceArgs', () => {
    it('reads the jpeg sequence from frame 0 and copies the original audio', () => {
        const args = buildFrameSequenceArgs({ ...base, audioInput: 'C:\\Temp\\audio.bin', audioMode: 'copy' });

        expect(args[args.indexOf('-framerate') + 1]).toBe('60');
        expect(args[args.indexOf('-start_number') + 1]).toBe('0');
        expect(args[args.indexOf('-i') + 1]).toBe('C:\\Temp\\frames\\frame-%06d.jpg');
        expect(args[args.indexOf('-c:a') + 1]).toBe('copy');
        // 必选映射：音源没音轨时要让 ffmpeg 报错，而不是悄悄产出无声文件。
        expect(args).toContain('1:a:0');
        expect(args).not.toContain('1:a:0?');
        expect(args[args.indexOf('-t') + 1]).toBe('240.000');
        expect(args).not.toContain('-an');
        expect(args[args.length - 1]).toBe('C:\\out\\song.mp4');
    });

    it('transcodes to 320k aac when the source codec cannot be copied', () => {
        const args = buildFrameSequenceArgs({ ...base, audioInput: 'C:\\Temp\\audio.flac', audioMode: 'aac' });

        expect(args[args.indexOf('-c:a') + 1]).toBe('aac');
        expect(args[args.indexOf('-b:a') + 1]).toBe('320k');
    });

    it('drops the audio track entirely as the last resort', () => {
        const args = buildFrameSequenceArgs({ ...base, audioInput: null, audioMode: 'none' });

        expect(args).not.toContain('-c:a');
        expect(args).toContain('-an');
        expect(args.filter((arg: string) => arg === '-i')).toHaveLength(1);
    });

    it('raises the bitrate ceiling for 4K and lowers it for 720p', () => {
        const uhd = buildFrameSequenceArgs({ ...base, width: 3840, height: 2160 });
        expect(uhd[uhd.indexOf('-maxrate') + 1]).toBe('50M');

        const hd = buildFrameSequenceArgs({ ...base, width: 1280, height: 720 });
        expect(hd[hd.indexOf('-maxrate') + 1]).toBe('14M');
    });
});

describe('resolveFrameSequenceAudioMode', () => {
    it('copies only the codecs mp4 can carry verbatim', () => {
        expect(resolveFrameSequenceAudioMode('aac')).toBe('copy');
        expect(resolveFrameSequenceAudioMode('EAC3')).toBe('copy');
    });

    it('transcodes mp3 and flac, which would otherwise give a silent picture', () => {
        // mp3 塞进 mp4 是 ffmpeg 肯写、播放器不肯解的典型组合。
        expect(resolveFrameSequenceAudioMode('mp3')).toBe('aac');
        expect(resolveFrameSequenceAudioMode('flac')).toBe('aac');
        expect(resolveFrameSequenceAudioMode('')).toBe('aac');
    });
});
