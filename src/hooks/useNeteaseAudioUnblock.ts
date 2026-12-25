import { useCallback, useEffect, useState } from 'react';
import type { NeteaseAudioUnblockStatus } from '../types/neteaseUnblock';
import {
    emptyNeteaseAudioUnblockStatus,
    readNeteaseAudioUnblockStatus,
    writeNeteaseAudioUnblockEnabled,
} from '../services/neteaseUnblockClient';

// src/hooks/useNeteaseAudioUnblock.ts
// Keeps the renderer's view of the built-in NetEase audio source (UnblockNeteaseMusic) in sync with
// the netease source mod's main entry (sources/netease), which owns the switch and the replacement counters.

export const useNeteaseAudioUnblock = ({ isElectronWindow }: { isElectronWindow: boolean }) => {
    const [status, setStatus] = useState<NeteaseAudioUnblockStatus>(() => emptyNeteaseAudioUnblockStatus());

    const refreshStatus = useCallback(async () => {
        if (!isElectronWindow) {
            const nextStatus = emptyNeteaseAudioUnblockStatus();
            setStatus(nextStatus);
            return nextStatus;
        }
        const nextStatus = await readNeteaseAudioUnblockStatus();
        setStatus(nextStatus);
        return nextStatus;
    }, [isElectronWindow]);

    useEffect(() => {
        void refreshStatus();
        if (!isElectronWindow) return undefined;
        const onFocus = () => { void refreshStatus(); };
        window.addEventListener('focus', onFocus);
        const timer = window.setInterval(() => { void refreshStatus(); }, 10000);
        return () => {
            window.removeEventListener('focus', onFocus);
            window.clearInterval(timer);
        };
    }, [refreshStatus, isElectronWindow]);

    const setEnabled = useCallback(async (enabled: boolean) => {
        if (!isElectronWindow) {
            const nextStatus = emptyNeteaseAudioUnblockStatus(enabled);
            setStatus(nextStatus);
            return nextStatus;
        }
        const nextStatus = await writeNeteaseAudioUnblockEnabled(enabled);
        setStatus(nextStatus);
        return nextStatus;
    }, [isElectronWindow]);

    return {
        neteaseUnblockStatus: status,
        refreshNeteaseUnblockStatus: refreshStatus,
        setNeteaseUnblockEnabled: setEnabled,
    };
};
