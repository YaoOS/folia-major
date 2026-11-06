// src/utils/lyrics/lyricOffsetMemory.ts
// Per-song memory for the manual lyric-timeline offset (the "歌词时间轴偏移" control).
//
// The playback engine already exposes ONE shared, offset-applied lyric clock that every
// visualizer consumes, so this module deliberately does NOT touch any parsing, timing or
// visualizer logic. It only decides what the offset STARTS at when a song loads: the app used
// to reset it to 0 on every track change, throwing away a user's manual sync correction. Here we
// remember each song's last-used offset (keyed by the song's playback source ref, and clamped)
// and restore it the next time that song plays. A self-contained add-on: persist a number, recall
// a number.
//
// Storage follows the project convention (direct localStorage, snake_case key): a single JSON map
// of songKey -> offsetMs under 'lyric_timeline_offsets'.

import { clampLyricTimelineOffset } from './timelineOffset';
import { getPlaybackSourceRef } from '../appPlaybackGuards';
import type { SongResult } from '../../types';

const STORAGE_KEY = 'lyric_timeline_offsets';
// Safety valve so the map can't grow without bound over a library's lifetime. A Map keeps true
// insertion order within a session, so overflow drops the least-recently-written song.
const MAX_ENTRIES = 1000;

type SongKey = string | number | null | undefined;

let cache: Map<string, number> | null = null;

const normalizeKey = (songKey: SongKey): string | null => {
    if (songKey === null || songKey === undefined || songKey === '') {
        return null;
    }
    return String(songKey);
};

const hydrate = (): Map<string, number> => {
    if (cache) {
        return cache;
    }
    cache = new Map();
    if (typeof window === 'undefined') {
        return cache;
    }
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            for (const [key, value] of Object.entries(parsed)) {
                if (typeof value === 'number' && Number.isFinite(value) && value !== 0) {
                    cache.set(key, value);
                }
            }
        }
    } catch {
        // Corrupt or blocked storage: start empty. Never throw into the render/playback path.
    }
    return cache;
};

const persist = (map: Map<string, number>): void => {
    if (typeof window === 'undefined') {
        return;
    }
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
    } catch {
        // Storage full or blocked: keep the in-memory value, silently skip persistence.
    }
};

/** Saved offset (ms) for this song, or 0 when none was ever set - identical to the old reset default. */
export const readLyricOffset = (songKey: SongKey): number => {
    const key = normalizeKey(songKey);
    if (!key) {
        return 0;
    }
    const stored = hydrate().get(key);
    return stored === undefined ? 0 : clampLyricTimelineOffset(stored);
};

/** Remember (or forget, when 0) this song's manual offset. No-op without a stable song key. */
export const writeLyricOffset = (songKey: SongKey, offsetMs: number): void => {
    const key = normalizeKey(songKey);
    if (!key) {
        return;
    }
    const map = hydrate();
    // Re-key so the newest write moves to the end (keeps the overflow trim below LRU-ordered).
    map.delete(key);
    const clamped = clampLyricTimelineOffset(offsetMs);
    if (clamped !== 0) {
        map.set(key, clamped);
    }
    while (map.size > MAX_ENTRIES) {
        const oldest = map.keys().next().value as string | undefined;
        if (oldest === undefined) {
            break;
        }
        map.delete(oldest);
    }
    persist(map);
};

/**
 * 这首歌在记忆里的键。只拿 `song.id` 当键会把不同平台号码相同的歌串在一起（网易云与 QQ 的数字
 * id 撞得上），所以用 `getPlaybackSourceRef` 的 kind + providerId + mediaId：本地歌曲是扫描稳定的
 * 路径摘要，Navidrome 是服务器侧 id，在线歌曲按平台分开。
 */
export const lyricOffsetSongKey = (song: SongResult | null | undefined): string | null => {
    if (!song) return null;
    const sourceRef = getPlaybackSourceRef(song);
    if (sourceRef.kind === 'online') {
        return `online:${sourceRef.providerId}:${sourceRef.mediaId}`;
    }
    return `${sourceRef.kind}:${sourceRef.mediaId}`;
};

/** 记忆里这首歌还留着的偏移（读不到就是 0），给界面显示「已记住」用。 */
export const hasLyricOffsetMemory = (songKey: SongKey): boolean => readLyricOffset(songKey) !== 0;

/**
 * 旧版本按 `String(song.id)` 存过一批（不同平台会同号）。换成身份键之后这些条目还在，
 * 读的时候回落一次，读到就顺手搬到新键下，老键删掉。
 */
const legacySongKey = (song: SongResult): string => String(song.id);

/** 这首歌记住的偏移：先按身份键，再回落旧键（并顺手迁移）。 */
export const readLyricOffsetForSong = (song: SongResult | null | undefined): number => {
    if (!song) return 0;
    const key = lyricOffsetSongKey(song);
    if (!key) return 0;
    const current = readLyricOffset(key);
    if (current !== 0) return current;
    const legacyKey = legacySongKey(song);
    if (legacyKey === key) return 0;
    const legacy = readLyricOffset(legacyKey);
    if (legacy !== 0) {
        writeLyricOffset(key, legacy);
        writeLyricOffset(legacyKey, 0);
    }
    return legacy;
};

/** 记住这首歌的偏移，同时清掉旧键下同一首的那一条。 */
export const writeLyricOffsetForSong = (song: SongResult | null | undefined, offsetMs: number): void => {
    if (!song) return;
    const key = lyricOffsetSongKey(song);
    writeLyricOffset(key, offsetMs);
    const legacyKey = legacySongKey(song);
    if (legacyKey !== key) writeLyricOffset(legacyKey, 0);
};
