import { useCallback, useEffect, useState } from 'react';
import type { NeteaseAudioUnblockStatus } from '../types/neteaseUnblock';

// src/hooks/useNeteaseAudioUnblock.ts
// Keeps the renderer's view of the built-in NetEase audio source (UnblockNeteaseMusic) in sync with
// the main process, which owns the switch and the replacement counters.

const emptyStatus = (): NeteaseAudioUnblockStatus => ({
    enabled: true,
    available: true,
    replacements: 0,
    misses: 0,
    failures: 0,
    lastSource: null,
    lastReplacementAt: null,
    lastError: null,
});

export const useNeteaseAudioUnblock = ({ isElectronWindow }: { isElectronWindow: boolean }) => {
    const [status, setStatus] = useState<NeteaseAudioUnblockStatus>(() => emptyStatus());

    const refreshStatus = useCallback(async () => {
        if (!isElectronWindow || !window.electron?.getNeteaseUnblockStatus) {
            const nextStatus = emptyStatus();
            setStatus(nextStatus);
            return nextStatus;
        }
        const nextStatus = await window.electron.getNeteaseUnblockStatus();
        setStatus(nextStatus);
        return nextStatus;
    }, [isElectronWindow]);

    useEffect(() => {
        void refreshStatus();
        return window.electron?.onNeteaseUnblockStatusChanged?.(setStatus);
    }, [refreshStatus]);

    const setEnabled = useCallback(async (enabled: boolean) => {
        if (!window.electron?.setNeteaseUnblockEnabled) {
            return emptyStatus();
        }
        const nextStatus = await window.electron.setNeteaseUnblockEnabled(enabled);
        setStatus(nextStatus);
        return nextStatus;
    }, []);

    return {
        neteaseUnblockStatus: status,
        refreshNeteaseUnblockStatus: refreshStatus,
        setNeteaseUnblockEnabled: setEnabled,
    };
};
