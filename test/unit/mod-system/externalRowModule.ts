import { createRequire } from 'module';

// test/unit/mod-system/externalRowModule.ts
// 在 loaderHarness 载入 modSystem.cjs 之前给 builtinSources.cjs 的缓存放一张合成的 external 行：
// 本仓库里网易云已回到内置包（不再是 external 行），“外部行的数据清理”规则仍用一张测试专用外部行验证。

export const EXTERNAL_ROW_SOURCE_ID = 'testexternal';

const require = createRequire(import.meta.url);
const resolved = require.resolve('../../../electron/modSystem/builtinSources.cjs');
const real = require('../../../electron/modSystem/builtinSources.cjs');
const row = Object.freeze({
    ...real.builtinSourceRow('qq'),
    sources: [EXTERNAL_ROW_SOURCE_ID],
    storeKeys: [],
    partitions: [],
    userDataDirs: [],
    native: [],
    external: Object.freeze({ awesome: 'folium-testexternal' }),
});
const externalSources = Object.freeze({
    ...real.EXTERNAL_SOURCES,
    [EXTERNAL_ROW_SOURCE_ID]: Object.freeze({ modId: EXTERNAL_ROW_SOURCE_ID, awesome: 'folium-testexternal' }),
});
require.cache[resolved] = {
    ...require.cache[resolved],
    id: resolved,
    filename: resolved,
    loaded: true,
    exports: {
        ...real,
        BUILTIN_SOURCE_TABLE: { ...real.BUILTIN_SOURCE_TABLE, [EXTERNAL_ROW_SOURCE_ID]: row },
        EXTERNAL_SOURCES: externalSources,
        builtinSourceRow: (modId: string) => (modId === EXTERNAL_ROW_SOURCE_ID ? row : real.builtinSourceRow(modId)),
        builtinModOfSource: (sourceId: string) => (sourceId === EXTERNAL_ROW_SOURCE_ID ? EXTERNAL_ROW_SOURCE_ID : real.builtinModOfSource(sourceId)),
    },
} as NodeJS.Module;
