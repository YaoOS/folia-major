import { describe, expect, it, vi } from 'vitest';

// test/unit/netease/neteaseUnblock.test.ts

const {
    applyUnblockResults,
    collectUnblockCandidates,
    createIssuedMediaPolicy,
    createNeteaseAudioUnblock,
    harvestSongMetadata,
    harvestUnplayableIds,
    hasLoggedInSession,
    isPlayerUrlUri,
    parseRequestedIds,
    parseSourceOrder,
    toMatchMetadata,
} = require('../../../sources/netease/main/neteaseUnblock.cjs') as {
    isPlayerUrlUri: (uri: string) => boolean;
    hasLoggedInSession: (cookie: unknown) => boolean;
    parseSourceOrder: (value: unknown) => string[] | null;
    parseRequestedIds: (data: unknown) => string[];
    collectUnblockCandidates: (body: unknown) => Array<{ id: string; index: number }>;
    applyUnblockResults: (body: unknown, results: Map<string, Record<string, unknown>>) => number;
    toMatchMetadata: (song: unknown) => Record<string, unknown> | null;
    harvestSongMetadata: (body: unknown, sink: (metadata: Record<string, unknown>) => void) => number;
    harvestUnplayableIds: (body: unknown, sink: (id: string) => void) => number;
    createIssuedMediaPolicy: (options?: Record<string, unknown>) => {
        register: (url: string) => void;
        allows: (details: Record<string, unknown>) => boolean;
        followRedirect: (details: Record<string, unknown>) => void;
    };
    createNeteaseAudioUnblock: (options: Record<string, unknown>) => {
        buildStatus: () => Record<string, unknown>;
        describe: () => Record<string, unknown>;
        isEnabled: () => boolean;
        setEnabled: (enabled: boolean) => Record<string, unknown>;
        waitForPrefetchIdle: () => Promise<void>;
        wrapRequest: (request: (uri: string, data?: unknown, options?: unknown) => Promise<unknown>) =>
            (uri: string, data?: unknown, options?: unknown) => Promise<any>;
    };
};

const SETTING_KEY = 'NETEASE_AUDIO_UNBLOCK_ENABLED';

const createStore = (initial: Record<string, unknown> = {}) => {
    const values = new Map(Object.entries(initial));
    return {
        get: vi.fn((key: string) => values.get(key)),
        set: vi.fn((key: string, value: unknown) => { values.set(key, value); }),
    };
};

const quietLogger = { log: vi.fn(), warn: vi.fn() };

// 网易自己回的那种「放不了」的响应：给不出地址 + 会员档位。
const unplayableResponse = () => ({
    status: 200,
    body: { code: 200, data: [{ id: 186016, url: null, code: 404, fee: 1, freeTrialInfo: null }] },
    cookie: [],
});

const loggedInOptions = () => ({ cookie: '__csrf=abc; MUSIC_U=0123456789abcdef; os=pc' });
const anonymousOptions = () => ({ cookie: 'MUSIC_A=anon-token' });

// 共用的构造器：默认开关打开、日志静音，各用例只覆盖自己关心的那一项。
const createUnblock = (overrides: Record<string, unknown> = {}) => {
    const store = createStore({ [SETTING_KEY]: true });
    const onAudioUrl = vi.fn();
    const unblock = createNeteaseAudioUnblock({
        store,
        enabledSettingKey: SETTING_KEY,
        logger: quietLogger,
        onAudioUrl,
        ...overrides,
    });
    return { unblock, store, onAudioUrl };
};

describe('NetEase built-in audio source (UnblockNeteaseMusic)', () => {
    describe('request classification', () => {
        it('recognizes both player URL endpoints and nothing else', () => {
            expect(isPlayerUrlUri('/api/song/enhance/player/url/v1')).toBe(true);
            expect(isPlayerUrlUri('/api/song/enhance/player/url')).toBe(true);
            expect(isPlayerUrlUri('https://interface3.music.163.com/api/song/enhance/player/url/v1')).toBe(true);
            expect(isPlayerUrlUri('/api/song/enhance/download/url')).toBe(false);
            expect(isPlayerUrlUri('/api/song/enhance/privilege')).toBe(false);
            expect(isPlayerUrlUri('')).toBe(false);
        });

        it('requires a signed-in session rather than the anonymous one', () => {
            expect(hasLoggedInSession(loggedInOptions().cookie)).toBe(true);
            expect(hasLoggedInSession({ MUSIC_U: 'token' })).toBe(true);
            expect(hasLoggedInSession(anonymousOptions().cookie)).toBe(false);
            expect(hasLoggedInSession('')).toBe(false);
            expect(hasLoggedInSession(undefined)).toBe(false);
            // 空值的 MUSIC_U 是 cookie 被截断的样子，不能当成登录。
            expect(hasLoggedInSession('MUSIC_U=')).toBe(false);
        });

        it('picks only the entries NetEase cannot serve', () => {
            const body = {
                code: 200,
                data: [
                    { id: 1, url: 'https://m70x.music.126.net/a.mp3', code: 200, fee: 0 },
                    { id: 2, url: null, code: 404, fee: 1 },
                    { id: 3, url: 'https://m70x.music.126.net/b.mp3', code: 200, freeTrialInfo: { start: 0, end: 30 } },
                    { id: 4, url: null, code: 200, fee: 4 },
                    { id: 5, url: 'https://m70x.music.126.net/c.mp3', code: 200, fee: 0, freeTrialInfo: null },
                ],
            };

            expect(collectUnblockCandidates(body).map(candidate => candidate.id)).toEqual(['2', '3', '4']);
        });

        it('supports the single-object data shape and skips entries without an id', () => {
            expect(collectUnblockCandidates({ code: 200, data: { id: 7, url: null, code: 404 } }))
                .toEqual([{ id: '7', index: 0 }]);
            expect(collectUnblockCandidates({ code: 200, data: { url: null, code: 404 } })).toEqual([]);
            expect(collectUnblockCandidates(null)).toEqual([]);
        });
    });

    describe('response rewriting', () => {
        it('writes back the same fields NetEase would have returned', () => {
            const body = unplayableResponse().body;
            const replaced = applyUnblockResults(body, new Map([['186016', {
                url: 'http://bd-er.kuwo.cn/4b48486a/resource/30106/trackmedia/M800000bYDlc2XxKLs.mp3?from=bodian',
                br: 320000,
                size: 10792943,
                source: 'bodian',
            }]]));

            expect(replaced).toBe(1);
            expect(body.data[0]).toMatchObject({
                id: 186016,
                url: 'http://bd-er.kuwo.cn/4b48486a/resource/30106/trackmedia/M800000bYDlc2XxKLs.mp3?from=bodian',
                br: 320000,
                size: 10792943,
                type: 'mp3',
                code: 200,
                fee: 0,
                freeTrialInfo: null,
            });
        });

        it('marks lossless results as flac and keeps md5 when the source provides it', () => {
            const body = { code: 200, data: [{ id: 9, url: null, code: 404 }] };
            applyUnblockResults(body, new Map([['9', { url: 'http://cdn.example/a.flac', br: 999000, md5: 'deadbeef' }]]));

            expect(body.data[0]).toMatchObject({ type: 'flac', md5: 'deadbeef' });
        });

        it('leaves playable entries and unmatched ids untouched', () => {
            const body = {
                code: 200,
                data: [
                    { id: 1, url: 'https://m70x.music.126.net/a.mp3', code: 200, fee: 0 },
                    { id: 2, url: null, code: 404, fee: 1 },
                ],
            };

            expect(applyUnblockResults(body, new Map([['3', { url: 'http://cdn.example/c.mp3' }]]))).toBe(0);
            expect(body.data[0].url).toBe('https://m70x.music.126.net/a.mp3');
            expect(body.data[1].url).toBeNull();
        });
    });

    describe('request pipeline hook', () => {
        it('replaces the URL for a signed-in request NetEase cannot serve', async () => {
            const match = vi.fn().mockResolvedValue({ url: 'http://bd-er.kuwo.cn/a.mp3', br: 320000, size: 42, source: 'bodian' });
            const { unblock, onAudioUrl } = createUnblock({ loadMatcher: () => match });
            const request = vi.fn().mockResolvedValue(unplayableResponse());

            const response = await unblock.wrapRequest(request)('/api/song/enhance/player/url/v1', { ids: '[186016]' }, loggedInOptions());

            expect(request).toHaveBeenCalledTimes(1);
            // 没有元数据可用时第三个参数是 undefined，UNM 自己去查歌名歌手。
            expect(match).toHaveBeenCalledWith('186016', undefined, undefined);
            expect(response.body.data[0].url).toBe('http://bd-er.kuwo.cn/a.mp3');
            expect(onAudioUrl).toHaveBeenCalledWith('http://bd-er.kuwo.cn/a.mp3');
            expect(unblock.buildStatus()).toMatchObject({ enabled: true, replacements: 1, failures: 0, lastSource: 'bodian' });
        });

        it('does not touch an anonymous (not signed-in) request', async () => {
            const match = vi.fn();
            const { unblock } = createUnblock({ loadMatcher: () => match });
            const request = vi.fn().mockResolvedValue(unplayableResponse());

            const response = await unblock.wrapRequest(request)('/api/song/enhance/player/url/v1', {}, anonymousOptions());

            expect(match).not.toHaveBeenCalled();
            expect(response.body.data[0].url).toBeNull();
        });

        it('stays off when the setting is disabled', async () => {
            const match = vi.fn();
            const { unblock, store } = createUnblock({ loadMatcher: () => match });
            expect(unblock.setEnabled(false)).toMatchObject({ enabled: false });
            expect(store.set).toHaveBeenCalledWith(SETTING_KEY, false);

            const request = vi.fn().mockResolvedValue(unplayableResponse());
            await unblock.wrapRequest(request)('/api/song/enhance/player/url/v1', {}, loggedInOptions());

            expect(match).not.toHaveBeenCalled();
        });

        it('ignores endpoints outside the player URL family', async () => {
            const match = vi.fn();
            const { unblock } = createUnblock({ loadMatcher: () => match });
            const request = vi.fn().mockResolvedValue(unplayableResponse());

            await unblock.wrapRequest(request)('/api/song/enhance/download/url', {}, loggedInOptions());

            expect(match).not.toHaveBeenCalled();
        });

        it('hands back the original response when no source can be found', async () => {
            const match = vi.fn().mockRejectedValue(new Error('No audioData!'));
            const { unblock } = createUnblock({ loadMatcher: () => match });
            const request = vi.fn().mockResolvedValue(unplayableResponse());

            const response = await unblock.wrapRequest(request)('/api/song/enhance/player/url/v1', {}, loggedInOptions());

            expect(response.body.data[0].url).toBeNull();
            expect(response.body.data[0].code).toBe(404);
            // 所有音源都没有这首歌是正常结果：只记 misses，不当作内置音源故障，也不给界面留错误行。
            expect(unblock.buildStatus()).toMatchObject({ replacements: 0, misses: 1, failures: 0, lastError: null });
        });

        it('records a timeout as a real failure and still returns the upstream response', async () => {
            const match = vi.fn().mockReturnValue(new Promise(() => {}));
            const { unblock } = createUnblock({ loadMatcher: () => match, matchTimeoutMs: 5 });
            const request = vi.fn().mockResolvedValue(unplayableResponse());

            const response = await unblock.wrapRequest(request)('/api/song/enhance/player/url/v1', {}, loggedInOptions());

            expect(response.body.data[0].url).toBeNull();
            expect(unblock.buildStatus()).toMatchObject({ replacements: 0, misses: 0, failures: 1 });
            expect(String(unblock.buildStatus().lastError)).toContain('timed out after 5ms');
        });

        it('degrades to the upstream response when the matcher cannot be loaded', async () => {
            const { unblock } = createUnblock({ loadMatcher: () => { throw new Error('cannot find module'); } });
            const request = vi.fn().mockResolvedValue(unplayableResponse());

            const response = await unblock.wrapRequest(request)('/api/song/enhance/player/url/v1', {}, loggedInOptions());

            // 依赖缺失不能让这次播放变成请求失败：响应原样返回，状态里留下原因。
            expect(response.body.data[0].url).toBeNull();
            expect(unblock.buildStatus()).toMatchObject({ replacements: 0, misses: 0, failures: 1, available: false });
            expect(String(unblock.describe().matcher)).toContain('cannot find module');
        });

        it('passes a playable response straight through', async () => {
            const match = vi.fn();
            const { unblock } = createUnblock({ loadMatcher: () => match });
            const playable = { status: 200, body: { code: 200, data: [{ id: 1, url: 'https://m70x.music.126.net/a.mp3', code: 200, fee: 0 }] } };
            const request = vi.fn().mockResolvedValue(playable);

            const response = await unblock.wrapRequest(request)('/api/song/enhance/player/url/v1', {}, loggedInOptions());

            expect(match).not.toHaveBeenCalled();
            expect(response).toBe(playable);
        });
    });

    describe('song metadata reuse', () => {
        it('reads both the v3 and the legacy song shapes', () => {
            expect(toMatchMetadata({
                id: 186016,
                name: '晴天',
                alia: ['Sunny Day'],
                ar: [{ id: 6452, name: '周杰伦' }],
                al: { id: 186015, name: '叶惠美' },
                dt: 269000,
            })).toEqual({
                id: '186016',
                name: '晴天',
                alias: ['Sunny Day'],
                duration: 269000,
                album: { id: 186015, name: '叶惠美' },
                artists: [{ id: 6452, name: '周杰伦' }],
            });

            expect(toMatchMetadata({
                id: 2,
                name: 'Legacy',
                alias: ['Alias'],
                artists: [{ id: 1, name: 'A' }],
                album: { id: 3, name: 'Album' },
                duration: 1000,
            })).toMatchObject({ id: '2', name: 'Legacy', alias: ['Alias'], duration: 1000 });

            // 没有 id 或没有歌名的条目对搜索没有价值。
            expect(toMatchMetadata({ id: 1 })).toBeNull();
            expect(toMatchMetadata({ name: 'no id' })).toBeNull();
            expect(toMatchMetadata(null)).toBeNull();
        });

        it('harvests songs out of every container the pipeline can carry', () => {
            const seen = new Map<string, Record<string, unknown>>();
            const sink = (metadata: Record<string, unknown>) => seen.set(String(metadata.id), metadata);

            expect(harvestSongMetadata({ songs: [{ id: 1, name: 'a', ar: [{ name: 'x' }] }] }, sink)).toBe(1);
            expect(harvestSongMetadata({ playlist: { tracks: [{ id: 2, name: 'b' }] } }, sink)).toBe(1);
            expect(harvestSongMetadata({ result: { songs: [{ id: 3, name: 'c' }] } }, sink)).toBe(1);
            expect(harvestSongMetadata({ data: [{ id: 4, name: 'd' }] }, sink)).toBe(1);
            expect(harvestSongMetadata({ code: 200 }, sink)).toBe(0);
            expect([...seen.keys()]).toEqual(['1', '2', '3', '4']);
        });

        it('passes harvested metadata to the matcher instead of letting it refetch the song', async () => {
            const match = vi.fn().mockResolvedValue({ url: 'http://bd-er.kuwo.cn/a.mp3', source: 'bodian' });
            const { unblock } = createUnblock({ loadMatcher: () => match });
            const request = vi.fn()
                .mockResolvedValueOnce({
                    status: 200,
                    body: { songs: [{ id: 186016, name: '晴天', ar: [{ id: 6452, name: '周杰伦' }], al: { id: 1, name: '叶惠美' }, dt: 269000 }] },
                })
                .mockResolvedValue(unplayableResponse());
            const wrapped = unblock.wrapRequest(request);

            await wrapped('/api/v3/song/detail', {}, loggedInOptions());
            await wrapped('/api/song/enhance/player/url/v1', {}, loggedInOptions());

            expect(match).toHaveBeenCalledWith('186016', undefined, expect.objectContaining({ name: '晴天' }));
        });
    });

    describe('replacement cache', () => {
        // 换源会就地改写响应体，所以每次调用都要给一份新的（真实管线里上游每次也是新对象）。
        const freshResponses = () => vi.fn().mockImplementation(async () => unplayableResponse());

        it('serves a repeat request from the cache instead of matching again', async () => {
            const match = vi.fn().mockResolvedValue({ url: 'http://bd-er.kuwo.cn/a.mp3', source: 'bodian' });
            const { unblock } = createUnblock({ loadMatcher: () => match });
            const request = freshResponses();
            const wrapped = unblock.wrapRequest(request);

            const first = await wrapped('/api/song/enhance/player/url/v1', {}, loggedInOptions());
            const second = await wrapped('/api/song/enhance/player/url/v1', {}, loggedInOptions());

            // 音质降级重试 / 重播走的是同一条路径：上游请求照发，但不再匹配一遍。
            expect(request).toHaveBeenCalledTimes(2);
            expect(match).toHaveBeenCalledTimes(1);
            expect(first.body.data[0].url).toBe('http://bd-er.kuwo.cn/a.mp3');
            expect(second.body.data[0].url).toBe('http://bd-er.kuwo.cn/a.mp3');
            expect(unblock.describe()).toMatchObject({ cacheHits: 1, replacements: 2 });
        });

        it('shares one match between requests that arrive before the first resolves', async () => {
            let release: (value: unknown) => void = () => {};
            const match = vi.fn().mockImplementation(() => new Promise(resolve => { release = resolve; }));
            const { unblock } = createUnblock({ loadMatcher: () => match });
            const request = freshResponses();
            const wrapped = unblock.wrapRequest(request);

            const pending = [wrapped('/api/song/enhance/player/url/v1', {}, loggedInOptions())];
            await Promise.resolve();
            pending.push(wrapped('/api/song/enhance/player/url/v1', {}, loggedInOptions()));
            await Promise.resolve();
            release({ url: 'http://bd-er.kuwo.cn/a.mp3', source: 'bodian' });
            const [first, second] = await Promise.all(pending);

            expect(match).toHaveBeenCalledTimes(1);
            expect(first.body.data[0].url).toBe('http://bd-er.kuwo.cn/a.mp3');
            expect(second.body.data[0].url).toBe('http://bd-er.kuwo.cn/a.mp3');
            expect(unblock.describe()).toMatchObject({ dedupeHits: 1 });
        });

        it('matches again once the cached URL expires', async () => {
            let clock = 1000;
            const match = vi.fn().mockResolvedValue({ url: 'http://bd-er.kuwo.cn/a.mp3', source: 'bodian' });
            const { unblock } = createUnblock({ loadMatcher: () => match, now: () => clock });
            const request = freshResponses();
            const wrapped = unblock.wrapRequest(request);

            await wrapped('/api/song/enhance/player/url/v1', {}, loggedInOptions());
            clock += 11 * 60 * 1000;
            await wrapped('/api/song/enhance/player/url/v1', {}, loggedInOptions());

            // 第三方 CDN 的地址是带签名的短时链接，过了 TTL 必须重新取。
            expect(match).toHaveBeenCalledTimes(2);
        });
    });

    describe('upstream bypass and prefetch', () => {
        const urlRequest = '/api/song/enhance/player/url/v1';

        it('skips the upstream request right after NetEase said the song is unplayable', async () => {
            const match = vi.fn().mockResolvedValue({ url: 'http://bd-er.kuwo.cn/a.mp3', br: 320000, size: 99, source: 'bodian' });
            const { unblock, onAudioUrl } = createUnblock({ loadMatcher: () => match });
            const request = vi.fn().mockImplementation(async () => unplayableResponse());
            const wrapped = unblock.wrapRequest(request);

            const first = await wrapped(urlRequest, { ids: '[186016]' }, loggedInOptions());
            const second = await wrapped(urlRequest, { ids: '[186016]' }, loggedInOptions());

            // 90 秒内同一首歌再问一次：不再经过上游，也不再匹配。
            expect(request).toHaveBeenCalledTimes(1);
            expect(match).toHaveBeenCalledTimes(1);
            expect(second.status).toBe(200);
            expect(second.body).toMatchObject({ code: 200 });
            expect(second.body.data[0]).toMatchObject({ id: 186016, code: 200, fee: 0, br: 320000, size: 99, type: 'mp3' });
            expect(second.cookie).toEqual([]);
            // 绕过的路径同样要把地址登记进 CORS 白名单。
            expect(onAudioUrl).toHaveBeenCalledTimes(1);
            // replacements 记的是「真的去取了一次源」，界面上的「已替换」才不会被绕过路径灌水。
            expect(unblock.describe()).toMatchObject({ bypassHits: 1, replacements: 1 });
        });

        it('still asks upstream when the song was untouched, anonymous, disabled or stale', async () => {
            const match = vi.fn().mockResolvedValue({ url: 'http://bd-er.kuwo.cn/a.mp3', source: 'bodian' });
            const request = vi.fn().mockImplementation(async () => unplayableResponse());

            // 没换过源的歌：上游照发。
            const plain = createUnblock({ loadMatcher: () => match });
            await plain.unblock.wrapRequest(request)(urlRequest, { ids: '[186016]' }, loggedInOptions());
            expect(request).toHaveBeenCalledTimes(1);

            // 匿名会话不参与绕过。
            const anonymous = createUnblock({ loadMatcher: () => match });
            const anonWrapped = anonymous.unblock.wrapRequest(request);
            await anonWrapped(urlRequest, { ids: '[186016]' }, loggedInOptions());
            await anonWrapped(urlRequest, { ids: '[186016]' }, anonymousOptions());
            expect(request).toHaveBeenCalledTimes(3);

            // 开关关掉后不再拦截。
            const disabled = createUnblock({ loadMatcher: () => match });
            const disabledWrapped = disabled.unblock.wrapRequest(request);
            await disabledWrapped(urlRequest, { ids: '[186016]' }, loggedInOptions());
            disabled.unblock.setEnabled(false);
            await disabledWrapped(urlRequest, { ids: '[186016]' }, loggedInOptions());
            expect(request).toHaveBeenCalledTimes(5);

            // 过了 90 秒窗口就重新问上游（缓存仍在，所以只是不再跳过）。
            let clock = 1000;
            const expiring = createUnblock({ loadMatcher: () => match, now: () => clock });
            const expiringWrapped = expiring.unblock.wrapRequest(request);
            await expiringWrapped(urlRequest, { ids: '[186016]' }, loggedInOptions());
            clock += 91 * 1000;
            await expiringWrapped(urlRequest, { ids: '[186016]' }, loggedInOptions());
            expect(request).toHaveBeenCalledTimes(7);
        });

        it('parses requested ids out of both endpoints', () => {
            expect(parseRequestedIds({ ids: '[186016]' })).toEqual(['186016']);
            expect(parseRequestedIds({ ids: '[1,2,3]' })).toEqual(['1', '2', '3']);
            expect(parseRequestedIds({ ids: '7' })).toEqual(['7']);
            expect(parseRequestedIds({ ids: '[1,1]' })).toEqual(['1']);
            expect(parseRequestedIds({})).toEqual([]);
            expect(parseRequestedIds({ ids: null })).toEqual([]);
        });

        it('prefetches songs whose privilege says this account cannot play them', async () => {
            const match = vi.fn().mockResolvedValue({ url: 'http://bd-er.kuwo.cn/a.mp3', source: 'bodian' });
            const { unblock } = createUnblock({ loadMatcher: () => match });
            const request = vi.fn().mockImplementation(async (uri: string) => (uri.includes('/song/detail')
                ? {
                    status: 200,
                    body: {
                        songs: [{ id: 186016, name: '晴天', ar: [{ name: '周杰伦' }], al: { name: '叶惠美' }, dt: 269000 }],
                        privileges: [
                            { id: 186016, pl: 0, st: 0 },
                            { id: 2, pl: 320000, st: 0 },
                            { id: 3, pl: 0, st: -200 },
                        ],
                    },
                }
                : unplayableResponse()));
            const wrapped = unblock.wrapRequest(request);

            await wrapped('/api/v3/song/detail', {}, loggedInOptions());
            await unblock.waitForPrefetchIdle();

            // 只预取「pl 为 0 且未下架」的那一首。
            expect(match).toHaveBeenCalledTimes(1);
            expect(match).toHaveBeenCalledWith('186016', undefined, expect.objectContaining({ name: '晴天' }));
            expect(unblock.describe()).toMatchObject({ prefetches: 1 });
        });

        it('reads unplayable ids only from privilege records', () => {
            const seen: string[] = [];
            harvestUnplayableIds({
                privileges: [{ id: 1, pl: 0, st: 0 }, { id: 2, pl: 999000, st: 0 }],
                data: [{ id: 3, pl: 0, st: -200 }, { id: 4, pl: 0, st: 0 }],
            }, (id: string) => seen.push(id));

            expect(seen).toEqual(['1', '4']);
        });
    });

    describe('source order environment override', () => {
        it('parses a comma-separated order and drops junk', () => {
            expect(parseSourceOrder('kuwo, qq ,migu')).toEqual(['kuwo', 'qq', 'migu']);
            expect(parseSourceOrder('kugou,,kugou')).toEqual(['kugou']);
            expect(parseSourceOrder('')).toBeNull();
            expect(parseSourceOrder('   ')).toBeNull();
            expect(parseSourceOrder(undefined)).toBeNull();
        });
    });

    describe('issued media policy', () => {
        it('allows only registered media URLs, and follows redirects', () => {
            let clock = 1000;
            const policy = createIssuedMediaPolicy({ now: () => clock, ttlMs: 500 });
            policy.register('http://bd-er.kuwo.cn/a.mp3');

            expect(policy.allows({ url: 'http://bd-er.kuwo.cn/a.mp3', method: 'GET', resourceType: 'media' })).toBe(true);
            expect(policy.allows({ url: 'http://bd-er.kuwo.cn/b.mp3', method: 'GET', resourceType: 'media' })).toBe(false);
            expect(policy.allows({ url: 'http://bd-er.kuwo.cn/a.mp3', method: 'POST', resourceType: 'media' })).toBe(false);
            expect(policy.allows({ url: 'http://bd-er.kuwo.cn/a.mp3', method: 'GET', resourceType: 'image' })).toBe(false);

            policy.followRedirect({
                url: 'http://bd-er.kuwo.cn/a.mp3',
                method: 'GET',
                resourceType: 'media',
                redirectURL: 'http://bd-er.kuwo.cn/final.mp3',
            });
            expect(policy.allows({ url: 'http://bd-er.kuwo.cn/final.mp3', method: 'GET', resourceType: 'media' })).toBe(true);

            clock = 2000;
            expect(policy.allows({ url: 'http://bd-er.kuwo.cn/a.mp3', method: 'GET', resourceType: 'media' })).toBe(false);
            expect(policy.allows({ url: 'http://bd-er.kuwo.cn/final.mp3', method: 'GET', resourceType: 'media' })).toBe(false);
        });
    });
});
