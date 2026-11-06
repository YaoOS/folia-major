// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

// test/unit/utils/lyrics/lyricOffsetMemory.test.ts
// 每首歌的时间轴偏移记忆：写进去能读回来、写 0 等于忘掉、坏数据不炸、超过上限丢最久没动的那首。
//
// 模块里有一份读到内存的缓存，所以每条用例都重新 import 一次，别让上一条的值漏过来。

const STORAGE_KEY = 'lyric_timeline_offsets';

type MemoryModule = typeof import('../../../../src/utils/lyrics/lyricOffsetMemory');

let memory: MemoryModule;

describe('lyric offset memory', () => {
    beforeEach(async () => {
        localStorage.clear();
        vi.resetModules();
        memory = await import('../../../../src/utils/lyrics/lyricOffsetMemory');
    });

    it('reads back what it wrote for the same song', () => {
        memory.writeLyricOffset('12345', 375);

        expect(memory.readLyricOffset('12345')).toBe(375);
        expect(memory.readLyricOffset('67890')).toBe(0);
    });

    it('treats 0 as "forget this song" and drops the entry', () => {
        memory.writeLyricOffset('12345', -250);
        memory.writeLyricOffset('12345', 0);

        expect(memory.readLyricOffset('12345')).toBe(0);
        expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')).toEqual({});
    });

    it('answers 0 for a missing or unstable song key, and writes nothing', () => {
        memory.writeLyricOffset(null, 500);
        memory.writeLyricOffset(undefined, 500);
        memory.writeLyricOffset('', 500);

        expect(memory.readLyricOffset(null)).toBe(0);
        expect(memory.readLyricOffset(undefined)).toBe(0);
        expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')).toEqual({});
    });

    it('survives corrupt storage', () => {
        localStorage.setItem(STORAGE_KEY, '{not json');
        vi.resetModules();
        return import('../../../../src/utils/lyrics/lyricOffsetMemory').then(fresh => {
            fresh.writeLyricOffset('12345', 125);
            expect(fresh.readLyricOffset('12345')).toBe(125);
        });
    });

    it('ignores entries that are not finite numbers', async () => {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ a: 'x', b: null, c: 200 }));
        vi.resetModules();
        const fresh = await import('../../../../src/utils/lyrics/lyricOffsetMemory');

        expect(fresh.readLyricOffset('a')).toBe(0);
        expect(fresh.readLyricOffset('b')).toBe(0);
        expect(fresh.readLyricOffset('c')).toBe(200);
    });


    it('renews the oldest entry when it is written again', () => {
        for (let index = 0; index < 999; index += 1) {
            memory.writeLyricOffset(`song-${index}`, 125);
        }
        // 最旧的一条重新写一次 → 排到末尾，于是它不再是被挤掉的那个。
        memory.writeLyricOffset('song-0', 250);
        memory.writeLyricOffset('song-999', 125);
        memory.writeLyricOffset('song-1000', 125);

        expect(memory.readLyricOffset('song-0')).toBe(250);
        expect(memory.readLyricOffset('song-1')).toBe(0);
    });

    it('clamps what it stores and what it reads back', () => {
        memory.writeLyricOffset('loud', 999_999);
        expect(memory.readLyricOffset('loud')).toBe(60_000);

        // 旧版本可能已经写进越界值，读的时候也要收口。
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ legacy: 5_000_000 }));
        return import('../../../../src/utils/lyrics/lyricOffsetMemory').then(async () => {
            vi.resetModules();
            const fresh = await import('../../../../src/utils/lyrics/lyricOffsetMemory');
            expect(fresh.readLyricOffset('legacy')).toBe(60_000);
        });
    });

    it('keys songs by source ref so two platforms cannot share an offset', async () => {
        const { lyricOffsetSongKey } = await import('../../../../src/utils/lyrics/lyricOffsetMemory');
        const base = { id: '123', name: 'x', artists: [], album: { id: 'a', name: 'a' }, durationMs: 1 } as any;

        const netease = lyricOffsetSongKey({ ...base, providerId: 'netease' });
        const qq = lyricOffsetSongKey({ ...base, providerId: 'qq' });
        const local = lyricOffsetSongKey({ ...base, localRef: { songId: 'local-hash' } });

        expect(netease).toBe('online:netease:123');
        expect(qq).toBe('online:qq:123');
        expect(local).not.toBe(netease);
        expect(lyricOffsetSongKey(null)).toBeNull();
    });


    it('migrates an entry stored under the old raw-id key', async () => {
        const { lyricOffsetSongKey, readLyricOffsetForSong, writeLyricOffsetForSong } = memory;
        const song = { id: '209397', name: 'x', artists: [], album: { id: 'a', name: 'a' }, durationMs: 1, providerId: 'netease' } as any;
        const newKey = lyricOffsetSongKey(song);

        // 旧版本按裸 id 存过一条。
        memory.writeLyricOffset('209397', -250);

        expect(readLyricOffsetForSong(song)).toBe(-250);
        // 读到就搬到新键，老键删掉。
        expect(memory.readLyricOffset('209397')).toBe(0);
        expect(memory.readLyricOffset(newKey!)).toBe(-250);

        writeLyricOffsetForSong(song, 125);
        expect(memory.readLyricOffset(newKey!)).toBe(125);
    });

    it('keeps the newest writes and drops the oldest once it overflows', () => {
        for (let index = 0; index < 1000; index += 1) {
            memory.writeLyricOffset(`song-${index}`, 125);
        }

        expect(memory.readLyricOffset('song-0')).toBe(125);
        // 第 1000 条把最早的挤掉：上限 1000 条。
        memory.writeLyricOffset('song-1000', 125);
        expect(memory.readLyricOffset('song-0')).toBe(0);
        expect(memory.readLyricOffset('song-1000')).toBe(125);
        expect(Object.keys(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}'))).toHaveLength(1000);
    });
});
