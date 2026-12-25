"use strict";

// sources/netease/main/neteaseUnblock.cjs
// 内置音源：登录网易云之后，网易自己给不出可播地址的歌曲改由内置的 UnblockNeteaseMusic/server（UNM）
// 从第三方音源取址。位置在请求管线最内层（包在上游 util/request 外面），所以 /song/url/v1 的响应形态与
// 网易返回成功时完全一致，渲染进程与 omni 适配层都不需要新分支：只有「登录会话 + 开关打开」时才会替换。
// 取址失败、超时、provider 报错一律退化回上游响应——变灰歌曲宁可继续报不可播，也不能因此变成请求失败。
// 判定与改写是纯函数（collectUnblockCandidates / applyUnblockResults），匹配器经 loadMatcher 注入，
// 测试可以整体替换，不碰网络与上游包。

// 只认播放地址接口。下载（/api/song/enhance/download/url）与 privilege 不在内置音源的范围内。
const PLAYER_URL_PATHS = new Set([
  '/api/song/enhance/player/url',
  '/api/song/enhance/player/url/v1',
]);

const UNM_PACKAGE = '@unblockneteasemusic/server';
// 音源优先级与无损开关：默认走 UNM 自己的顺序（kugou → bodian → migu → ytdlp），需要时用这两个环境变量
// 覆盖（见 docs/technical.md 的〈内置音源〉）。无损开关必须在 UNM 被 require 之前设置，provider 是加载时读的。
const SOURCE_ORDER_ENV = 'FOLIA_UNM_SOURCES';
const FLAC_ENV = 'FOLIA_UNM_ENABLE_FLAC';
// UNM 用 pino 把每个失败音源的堆栈直接写 stdout（「这个源没有这首歌」是常态），默认压到 fatal，
// 需要排查时用 LOG_LEVEL=debug 打开。folia 自己的 [Netease Unblock] 日志不受影响。
const LOG_LEVEL_ENV = 'LOG_LEVEL';
const DEFAULT_LOG_LEVEL = 'fatal';
// 换源结果缓存：同一首歌在音质降级重试、重播、预取时会反复经过这里，命中就不必再匹配一遍。
// 第三方 CDN 的地址是带签名的短时链接，所以只留 10 分钟。
const REPLACEMENT_TTL_MS = 10 * 60 * 1000;
const REPLACEMENT_LIMIT = 256;
// 歌曲元数据缓存：UNM 的 find() 拿它做搜索关键字，比它自己去请求 music.163.com 快约 300ms。
const METADATA_TTL_MS = 30 * 60 * 1000;
const METADATA_LIMIT = 512;
// 一次响应里最多认多少条歌曲条目，防止把整张歌单的详情都塞进缓存。
const METADATA_PER_RESPONSE_LIMIT = 300;
// 网易刚刚明确说过「这首歌给不出地址」的窗口：这段时间内同一首歌再问一次，直接用缓存结果回，
// 连上游那一跳都省掉（灰歌在音质降级重试、重播时会连问好几次）。
const UPSTREAM_BYPASS_MS = 90 * 1000;
// 权限驱动的预取：网易的 privilege 里 pl 为 0 就是「这个账号播不了」，这种歌提前把源取好，
// 轮到播放时就是 0ms。预算刻意压得很低，避免整张歌单一次性把第三方音源打爆。
const PREFETCH_CONCURRENCY = 1;
const PREFETCH_LIMIT_PER_WINDOW = 24;
const PREFETCH_WINDOW_MS = 5 * 60 * 1000;
// 声音播放地址请求里一次最多解析多少个 id（批量接口的 ids 列表）。
const REQUEST_ID_LIMIT = 20;
// 匿名注册只发 MUSIC_A；有 MUSIC_U 才是真的登录过。任务前提是「登录网易云之后」，所以按登录令牌判定。
const LOGIN_COOKIE_NAME = 'MUSIC_U';
// 会员（fee 1）与付费专辑（fee 4）：网易给不出地址时这两个标记说明是版权档位不够，不是网络问题。
const MEMBERSHIP_FEE = 1;
const PURCHASE_FEE = 4;
// UNM 内部是 Promise.any（多个音源并发抢答），正常几百毫秒到几秒；这里是兜底，卡住时放行上游响应。
const MATCH_TIMEOUT_MS = 12000;
const DEFAULT_MEDIA_TTL_MS = 2 * 60 * 60 * 1000;
const MEDIA_POLICY_LIMIT = 2048;

const asRecord = (value) => (value && typeof value === 'object' ? value : null);

const readStoredBoolean = (store, key, fallback = false) => {
  const value = store.get(key);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.trim().toLowerCase() === 'true';
  if (typeof value === 'number') return value !== 0;
  return fallback;
};

const isTrueString = (value) => typeof value === 'string' && value.trim().toLowerCase() === 'true';

/** uri 在上游是 `/api/...` 形式，但留一条完整 URL 的退路，避免上游换写法后静默失效。 */
function isPlayerUrlUri(uri) {
  if (typeof uri !== 'string' || !uri) return false;
  let pathname = uri;
  try {
    pathname = new URL(uri, 'http://127.0.0.1').pathname;
  } catch {
    return false;
  }
  return PLAYER_URL_PATHS.has(pathname.replace(/\/+$/, ''));
}

/** cookie 可能是渲染进程拼好的字符串，也可能是上游转成的对象；两种都摊成 [名字, 值]。 */
function cookieEntries(cookie) {
  if (typeof cookie === 'string') {
    return cookie
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf('=');
        return index === -1
          ? [part.trim(), '']
          : [part.slice(0, index).trim(), part.slice(index + 1).trim()];
      });
  }

  const record = asRecord(cookie);
  if (!record) return [];
  return Object.entries(record).map(([name, value]) => [
    name,
    typeof value === 'string' ? value.trim() : String(value ?? ''),
  ]);
}

/** 请求带的是登录会话而不是匿名会话。 */
function hasLoggedInSession(cookie) {
  return cookieEntries(cookie).some(([name, value]) => name === LOGIN_COOKIE_NAME && value.length > 0);
}

const toSongId = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim()) return value.trim();
  return null;
};

/** 这一条需不需要换源：只有试听片段、没有地址、非 200，或标着会员 / 付费。 */
function needsReplacement(entry) {
  const record = asRecord(entry);
  if (!record) return false;
  if (record.freeTrialInfo && typeof record.freeTrialInfo === 'object') return true;
  if (!record.url) return true;
  if (record.code !== undefined && record.code !== null && Number(record.code) !== 200) return true;
  return [MEMBERSHIP_FEE, PURCHASE_FEE].includes(Number(record.fee));
}

/**
 * 定长 TTL 缓存：读时过期即删，写满就淘汰最早写入的一条。播放地址与歌曲元数据共用。
 */
function createMemoryCache({ ttlMs, limit, now = Date.now }) {
  const entries = new Map();
  return {
    get(key) {
      return this.inspect(key)?.value ?? null;
    },
    /** 连写入时刻一起给：调用方可能要判断「是不是刚刚才拿到」。 */
    inspect(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return null;
      }
      return { value: entry.value, storedAt: entry.storedAt };
    },
    set(key, value) {
      entries.delete(key);
      entries.set(key, { value, storedAt: now(), expiresAt: now() + ttlMs });
      while (entries.size > limit) entries.delete(entries.keys().next().value);
    },
    size: () => entries.size,
  };
}

/**
 * 把一条网易歌曲数据转成 UNM 的 find() 认的形状（它只要 name / artists / duration / album）。
 * v3 接口用 ar / al / dt / alia，老接口用 artists / album / duration / alias，两种都收。
 */
function toMatchMetadata(song) {
  const record = asRecord(song);
  if (!record) return null;
  const id = toSongId(record.id);
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  if (!id || !name) return null;
  const artists = Array.isArray(record.artists) ? record.artists : Array.isArray(record.ar) ? record.ar : [];
  const album = asRecord(record.album) ?? asRecord(record.al);
  const duration = Number(record.duration ?? record.dt);
  const alias = Array.isArray(record.alias) ? record.alias : Array.isArray(record.alia) ? record.alia : [];
  return {
    id,
    name,
    alias,
    ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
    ...(album ? { album: { id: album.id, name: typeof album.name === 'string' ? album.name : '' } } : {}),
    artists: artists
      .map((artist) => ({ id: asRecord(artist)?.id, name: String(asRecord(artist)?.name ?? '') }))
      .filter((artist) => artist.name !== ''),
  };
}

/**
 * 歌曲元数据的响应形状：歌单、专辑、搜索、单曲详情各有各的容器，这里枚举已知的几个，
 * 不做无界递归（响应可能是一整张歌单）。每份响应最多认 METADATA_PER_RESPONSE_LIMIT 条。
 * 返回真正收下的条数，方便测试。
 */
function harvestSongMetadata(body, sink) {
  const root = asRecord(body);
  if (!root) return 0;
  const containers = [
    root.songs,
    root.tracks,
    asRecord(root.playlist)?.tracks,
    asRecord(root.result)?.songs,
    Array.isArray(root.data) ? root.data : asRecord(root.data)?.songs,
  ];
  let harvested = 0;
  for (const container of containers) {
    if (!Array.isArray(container)) continue;
    for (const song of container) {
      if (harvested >= METADATA_PER_RESPONSE_LIMIT) return harvested;
      const metadata = toMatchMetadata(song);
      if (!metadata) continue;
      sink(metadata);
      harvested += 1;
    }
  }
  return harvested;
}

/**
 * 从 /api/song/enhance/player/url* 的响应里挑出要换源的条目。
 * data 既可能是数组（/song/url/v1 的 ids 形式），也可能是单条对象（老接口），两种都支持。
 */
function collectUnblockCandidates(body) {
  const record = asRecord(body);
  if (!record) return [];
  const data = record.data;
  const entries = Array.isArray(data) ? data : asRecord(data) ? [data] : [];
  const candidates = [];
  entries.forEach((entry, index) => {
    if (!needsReplacement(entry)) return;
    const id = toSongId(asRecord(entry)?.id);
    if (!id) return;
    candidates.push({ id, index });
  });
  return candidates;
}

/**
 * 权限记录里挑出「这个账号播不了」的歌曲 id：pl（可播档位）为 0 就是网易不会给地址。
 * 已下架（st < 0）的不预取——第三方音源通常也没有。
 */
function harvestUnplayableIds(body, sink) {
  const root = asRecord(body);
  if (!root) return 0;
  const privileges = [
    ...(Array.isArray(root.privileges) ? root.privileges : []),
    ...(Array.isArray(root.data) ? root.data : []),
    ...(Array.isArray(asRecord(root.playlist)?.privileges) ? asRecord(root.playlist).privileges : []),
  ];
  let found = 0;
  for (const privilege of privileges) {
    const record = asRecord(privilege);
    if (!record) continue;
    const id = toSongId(record.id);
    const playableLevel = Number(record.pl);
    const status = Number(record.st);
    if (!id || !Number.isFinite(playableLevel) || playableLevel > 0) continue;
    if (Number.isFinite(status) && status < 0) continue;
    sink(id);
    found += 1;
  }
  return found;
}

/** 播放地址请求里点名要的歌：v1 与老接口都用 data.ids（JSON 数组串）。 */
function parseRequestedIds(data) {
  const record = asRecord(data);
  if (!record) return [];
  const raw = record.ids ?? record.id;
  if (raw === undefined || raw === null) return [];
  const ids = String(raw).match(/\d+/g) ?? [];
  return [...new Set(ids)].slice(0, REQUEST_ID_LIMIT);
}

/**
 * 把一首歌的换源结果写回条目，字段与网易自己返回可播地址时一致（url / type / br / size / md5 / code / fee）。
 * 换源写回与「跳过上游直接给答案」两条路径共用它，免得字段集漂移。返回是否真的写了。
 */
function writeReplacement(target, song) {
  if (typeof song?.url !== 'string' || !song.url) return false;
  const br = Number(song.br);
  const size = Number(song.size);
  target.url = song.url;
  target.type = br === 999000 ? 'flac' : 'mp3';
  target.br = Number.isFinite(br) && br > 0 ? br : 128000;
  if (Number.isFinite(size) && size > 0) target.size = size;
  if (typeof song.md5 === 'string' && song.md5) target.md5 = song.md5;
  target.code = 200;
  target.fee = 0;
  target.freeTrialInfo = null;
  return true;
}

/**
 * 把 UNM 的结果写回响应条目。不改 id、level、encodeType 这些属于请求的参数，也不碰没取到地址的条目。
 * 返回实际替换的条数。
 */
function applyUnblockResults(body, results) {
  const record = asRecord(body);
  if (!record || !(results instanceof Map) || results.size === 0) return 0;
  const data = record.data;
  const entries = Array.isArray(data) ? data : asRecord(data) ? [data] : [];
  let replaced = 0;
  for (const entry of entries) {
    const target = asRecord(entry);
    if (!target) continue;
    const id = toSongId(target.id);
    const result = id ? results.get(id) : null;
    if (!result || !writeReplacement(target, result)) continue;
    replaced += 1;
  }
  return replaced;
}

const withTimeout = (promise, timeoutMs, label) => {
  if (!(timeoutMs > 0)) return promise;
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`${label} timed out after ${timeoutMs}ms`);
        // 超时与加载失败是机制本身出了问题；UNM 自己「没有音源」的 reject 不算。
        error.unblockInfrastructure = true;
        reject(error);
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
};

/** 逗号分隔的音源顺序；空串、空白项、重复项都丢掉，全部无效时返回 null（用 UNM 自己的默认顺序）。 */
function parseSourceOrder(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const sources = value
    .split(',')
    .map(source => source.trim())
    .filter(Boolean);
  return sources.length > 0 ? [...new Set(sources)] : null;
}

/**
 * 默认匹配器：加载 UNM、按环境变量设置音源顺序与无损开关。
 * UNM 用 pino 把每个失败音源的堆栈直接写 stdout（「这个源没有这首歌」是常态），
 * 默认压到 fatal，排查时用 LOG_LEVEL=debug 打开。
 */
function loadUnmMatcher(env = process.env) {
  if (!env[LOG_LEVEL_ENV]) env[LOG_LEVEL_ENV] = DEFAULT_LOG_LEVEL;
  if (!env.ENABLE_FLAC && isTrueString(env[FLAC_ENV])) env.ENABLE_FLAC = 'true';
  const matcher = require('@unblockneteasemusic/server');
  const sourceOrder = parseSourceOrder(env[SOURCE_ORDER_ENV]);
  if (sourceOrder) {
    // UNM 的 match(id, source) 在没显式传 source 时读 global.source（src/provider/match.js）。
    global.source = sourceOrder;
  }
  return matcher;
}

/**
 * 装已发地址的白名单：只有这里登记过的 URL 才允许注入 CORS 头。
 * 内置音源返回的是酷我 / 酷狗 / 咪咕等第三方 CDN 地址，它们不带 Access-Control-Allow-Origin，
 * 而播放元素是 crossOrigin="anonymous"（见 App.tsx），没有这一步会连播放都加载不了。
 */
function createIssuedMediaPolicy({ now = Date.now, ttlMs = DEFAULT_MEDIA_TTL_MS } = {}) {
  const issued = new Map();

  const normalize = (value) => {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      url.hash = '';
      return url;
    } catch {
      return null;
    }
  };

  const register = (value) => {
    const url = normalize(value);
    if (!url) return;
    issued.delete(url.href);
    issued.set(url.href, now() + ttlMs);
    while (issued.size > MEDIA_POLICY_LIMIT) issued.delete(issued.keys().next().value);
  };

  const allows = (details) => {
    if (!['media', 'xhr'].includes(details.resourceType)) return false;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(details.method)) return false;
    const url = normalize(details.url);
    if (!url) return false;
    const expiry = issued.get(url.href);
    if (expiry === undefined) return false;
    if (expiry > now()) return true;
    issued.delete(url.href);
    return false;
  };

  return {
    register,
    allows,
    // 第三方 CDN 普遍是一次性签名地址，会再跳一跳；跳转后的地址同样要放行。
    followRedirect(details) {
      if (allows(details) && typeof details.redirectURL === 'string') register(details.redirectURL);
    },
    size: () => issued.size,
  };
}

/**
 * 内置音源。store 与 enabledSettingKey 决定开关（默认打开，见 main.cjs 的设置项），
 * loadMatcher 默认加载 @unblockneteasemusic/server；onAudioUrl 把发出去的地址登记到 CORS 白名单。
 */
/**
 * store / enabledSettingKey：开关落在设置里（主进程直接用的情形）。
 * readEnabled / writeEnabled：开关由调用方保管（工作线程里没有 electron-store，镜像主进程的那份）。
 * 两者只需给一组；给了适配器就以适配器为准。
 */
function createNeteaseAudioUnblock({
  store = null,
  enabledSettingKey = null,
  readEnabled = null,
  writeEnabled = null,
  logger = console,
  loadMatcher = () => loadUnmMatcher(),
  onAudioUrl,
  matchTimeoutMs = MATCH_TIMEOUT_MS,
  defaultEnabled = true,
  now = Date.now,
}) {
  let matcher = null;
  let matcherError = null;
  // misses = 所有音源都没有这首歌（正常结果）；failures = 内置音源本身出了问题（依赖加载失败、超时）。
  // 两者分开记，界面上的「失败」才只表示真的坏了，而不是这首歌哪里都没有。
  const stats = {
    replacements: 0,
    misses: 0,
    failures: 0,
    cacheHits: 0,
    dedupeHits: 0,
    bypassHits: 0,
    prefetches: 0,
    lastError: null,
    lastReplacement: null,
  };
  const replacements = createMemoryCache({ ttlMs: REPLACEMENT_TTL_MS, limit: REPLACEMENT_LIMIT, now });
  const metadataCache = createMemoryCache({ ttlMs: METADATA_TTL_MS, limit: METADATA_LIMIT, now });
  /** 网易刚刚亲口说过「给不出地址」的歌曲，用来决定要不要跳过上游再问一次。 */
  const unplayableRecently = createMemoryCache({ ttlMs: UPSTREAM_BYPASS_MS, limit: REPLACEMENT_LIMIT, now });
  /** 同一首歌正在进行的匹配；并发请求共用它，避免重复命中音源。 */
  const inflight = new Map();
  const prefetch = { queue: [], active: 0, windowStartedAt: now(), windowCount: 0 };

  const isEnabled = () => {
    if (readEnabled) return Boolean(readEnabled());
    return readStoredBoolean(store, enabledSettingKey, defaultEnabled);
  };

  /** 上游包只有在真的要用时才加载：加载失败（打包缺依赖）不能让网易后端起不来。 */
  const ensureMatcher = () => {
    if (matcher) return matcher;
    if (matcherError) throw matcherError;
    try {
      matcher = loadMatcher();
      if (typeof matcher !== 'function') throw new Error(`${UNM_PACKAGE} did not export a match function`);
      return matcher;
    } catch (error) {
      matcherError = error instanceof Error ? error : new Error(String(error));
      matcherError.unblockInfrastructure = true;
      logger.warn(`[Netease Unblock] failed to load ${UNM_PACKAGE}: ${matcherError.message}`);
      throw matcherError;
    }
  };

  const noteFailure = (error) => {
    stats.failures += 1;
    stats.lastError = error instanceof Error ? error.message : String(error);
    logger.warn(`[Netease Unblock] ${stats.lastError}`);
  };

  const noteMiss = (id) => {
    stats.misses += 1;
    logger.log(`[Netease Unblock] no source has ${id}`);
  };

  /**
   * 取一首歌的第三方地址：先查换源缓存，再合并同一首歌的并发匹配（播放器常常同时发预取与播放两条），
   * 最后才真的调 UNM。元数据命中时传给 UNM，省掉它自己去 music.163.com 查歌名歌手那一跳。
   */
  const resolveUrl = async (id) => {
    const cached = replacements.get(id);
    if (cached) {
      stats.cacheHits += 1;
      return cached;
    }
    const pending = inflight.get(id);
    if (pending) {
      stats.dedupeHits += 1;
      return pending;
    }
    const request = (async () => {
      let match = null;
      try {
        match = ensureMatcher();
      } catch (error) {
        noteFailure(error);
        return null;
      }
      try {
        const metadata = metadataCache.get(id);
        const song = await withTimeout(
          Promise.resolve(match(id, undefined, metadata ?? undefined)),
          matchTimeoutMs,
          `unblock match ${id}`,
        );
        if (!song || typeof song.url !== 'string' || !song.url) {
          noteMiss(id);
          return null;
        }
        replacements.set(id, song);
        return song;
      } catch (error) {
        if (error?.unblockInfrastructure) noteFailure(error);
        else noteMiss(id);
        return null;
      }
    })();
    inflight.set(id, request);
    try {
      return await request;
    } finally {
      inflight.delete(id);
    }
  };

  /** 一次响应里的换源：单曲接口通常只有一条候选，批量接口（老 /song/url）可能多条。 */
  const replaceUnplayable = async (body, candidates) => {
    if (candidates.length === 0) return 0;
    const results = new Map();
    for (const candidate of candidates) {
      const song = await resolveUrl(candidate.id);
      if (!song) continue;
      results.set(candidate.id, song);
      onAudioUrl?.(song.url);
      stats.replacements += 1;
      stats.lastReplacement = { id: candidate.id, source: song.source ?? 'unm', at: now() };
    }
    if (results.size === 0) return 0;
    const replaced = applyUnblockResults(body, results);
    if (replaced > 0) {
      const latest = stats.lastReplacement;
      logger.log(`[Netease Unblock] replaced ${replaced} URL(s), latest source: ${latest?.source ?? 'unm'}`);
    }
    return replaced;
  };

  /** 预取队列：串行、有窗口预算，轮到播放时直接命中缓存。 */
  const drainPrefetch = () => {
    if (prefetch.active >= PREFETCH_CONCURRENCY) return;
    const id = prefetch.queue.shift();
    if (!id) return;
    prefetch.active += 1;
    prefetch.windowCount += 1;
    stats.prefetches += 1;
    void resolveUrl(id)
      .catch(() => null)
      .then(() => {
        prefetch.active -= 1;
        drainPrefetch();
      });
  };

  const enqueuePrefetch = (ids) => {
    if (prefetch.windowStartedAt + PREFETCH_WINDOW_MS <= now()) {
      prefetch.windowStartedAt = now();
      prefetch.windowCount = 0;
    }
    for (const id of ids) {
      if (prefetch.windowCount + prefetch.queue.length + prefetch.active >= PREFETCH_LIMIT_PER_WINDOW) break;
      if (replacements.get(id) || inflight.has(id) || prefetch.queue.includes(id)) continue;
      prefetch.queue.push(id);
    }
    drainPrefetch();
  };

  const prefetchIdle = () => (prefetch.active === 0 && prefetch.queue.length === 0
    ? Promise.resolve()
    : new Promise(resolve => setTimeout(resolve, 10)));

  /**
   * 网易刚说过这些歌给不出地址、并且我们手上就有换源结果时，直接给答案，不再问上游。
   * 只对「最近 90 秒内真的收到过不可播响应」的歌生效，所以不会盖掉能正常播放的歌曲。
   */
  const buildBypassResponse = (requestedIds) => {
    const data = [];
    for (const id of requestedIds) {
      const song = replacements.get(id);
      const unplayableAt = unplayableRecently.inspect(id)?.storedAt;
      if (!song || unplayableAt === undefined) return null;
      const entry = { id: Number(id), url: null, code: 404, fee: 1, freeTrialInfo: null };
      if (!writeReplacement(entry, song)) return null;
      data.push(entry);
    }
    return data.length > 0 ? { status: 200, body: { code: 200, data }, cookie: [] } : null;
  };

  /**
   * 包一层上游 request：先看能不能用「网易刚说过播不了」的缓存直接回答；否则照原样发请求，
   * 顺手收下响应里的歌曲元数据与可播性，只在播放地址接口、开关打开、且这次请求带的是登录会话时换源。
   * 这里永远不改变调用是否成功。
   */
  const wrapRequest = (request) => async (uri, data = {}, options = {}) => {
    const signedIn = hasLoggedInSession(options?.cookie);
    if (isEnabled() && isPlayerUrlUri(uri) && signedIn) {
      const bypass = buildBypassResponse(parseRequestedIds(data));
      if (bypass) {
        stats.bypassHits += 1;
        return bypass;
      }
    }

    const response = await request(uri, data, options);
    if (!isEnabled()) return response;
    const body = asRecord(asRecord(response)?.body);
    if (!body) return response;
    harvestSongMetadata(body, metadata => metadataCache.set(metadata.id, metadata));
    if (signedIn) {
      // 权限说「这个账号播不了」的歌提前取好源；用户点到它时就是 0ms。
      const unplayable = [];
      harvestUnplayableIds(body, id => unplayable.push(id));
      if (unplayable.length > 0) enqueuePrefetch(unplayable);
    }
    if (!isPlayerUrlUri(uri) || !signedIn) return response;
    const candidates = collectUnblockCandidates(body);
    if (candidates.length === 0) return response;
    for (const candidate of candidates) unplayableRecently.set(candidate.id, true);
    try {
      await replaceUnplayable(body, candidates);
    } catch (error) {
      noteFailure(error);
    }
    return response;
  };

  const describe = () => ({
    enabled: isEnabled(),
    matcher: matcher ? 'loaded' : matcherError ? `failed: ${matcherError.message}` : 'not-loaded',
    matchTimeoutMs,
    cachedReplacements: replacements.size(),
    cachedMetadata: metadataCache.size(),
    ...stats,
  });

  const buildStatus = () => ({
    enabled: isEnabled(),
    available: Boolean(matcher) || matcherError === null,
    replacements: stats.replacements,
    misses: stats.misses,
    failures: stats.failures,
    lastSource: stats.lastReplacement?.source ?? null,
    lastReplacementAt: stats.lastReplacement?.at ?? null,
    lastError: stats.lastError,
  });

  const setEnabled = (enabled) => {
    if (writeEnabled) writeEnabled(Boolean(enabled));
    else store.set(enabledSettingKey, Boolean(enabled));
    if (!enabled) matcherError = null;
    return buildStatus();
  };

  return {
    buildStatus,
    describe,
    isEnabled,
    setEnabled,
    waitForPrefetchIdle: prefetchIdle,
    wrapRequest,
  };
}

module.exports = {
  PLAYER_URL_PATHS,
  applyUnblockResults,
  collectUnblockCandidates,
  createIssuedMediaPolicy,
  createMemoryCache,
  createNeteaseAudioUnblock,
  harvestSongMetadata,
  harvestUnplayableIds,
  hasLoggedInSession,
  isPlayerUrlUri,
  loadUnmMatcher,
  needsReplacement,
  parseRequestedIds,
  parseSourceOrder,
  toMatchMetadata,
  writeReplacement,
};

const NETEASE_AUDIO_UNBLOCK_STORE_KEY = 'NETEASE_AUDIO_UNBLOCK_ENABLED';
module.exports.NETEASE_AUDIO_UNBLOCK_STORE_KEY = NETEASE_AUDIO_UNBLOCK_STORE_KEY;
