import { invokeModRpc } from '../mods/ipc';
import type { NeteaseAudioUnblockStatus } from '../types/neteaseUnblock';

// src/services/neteaseUnblockClient.ts
// 网易云音源模组里内置音源（UNM）的渲染进程客户端：状态与开关经模组 RPC 打给 sources/netease/main/index.ts，
// 宿主主进程不需要为此新增 IPC。

export const NETEASE_SOURCE_MOD_ID = 'netease';
const STATUS_RPC = 'audio-unblock-get-status';
const SET_ENABLED_RPC = 'audio-unblock-set-enabled';

export const emptyNeteaseAudioUnblockStatus = (enabled = true): NeteaseAudioUnblockStatus => ({
    enabled,
    available: true,
    replacements: 0,
    misses: 0,
    failures: 0,
    lastSource: null,
    lastReplacementAt: null,
    lastError: null,
});

export const readNeteaseAudioUnblockStatus = async (): Promise<NeteaseAudioUnblockStatus> => {
    try {
        const reply = await invokeModRpc(NETEASE_SOURCE_MOD_ID, STATUS_RPC, []);
        if (reply.ok && reply.result && typeof reply.result === 'object' && 'enabled' in reply.result) {
            return reply.result as NeteaseAudioUnblockStatus;
        }
    } catch {
        // 模组未加载或主进程暂不可达时回落默认状态。
    }
    return emptyNeteaseAudioUnblockStatus();
};

export const writeNeteaseAudioUnblockEnabled = async (enabled: boolean): Promise<NeteaseAudioUnblockStatus> => {
    try {
        const reply = await invokeModRpc(NETEASE_SOURCE_MOD_ID, SET_ENABLED_RPC, [enabled]);
        if (reply.ok && reply.result && typeof reply.result === 'object' && 'enabled' in reply.result) {
            return reply.result as NeteaseAudioUnblockStatus;
        }
    } catch {
        // 模组未加载：交给调用方按原状态显示。
    }
    return readNeteaseAudioUnblockStatus();
};
