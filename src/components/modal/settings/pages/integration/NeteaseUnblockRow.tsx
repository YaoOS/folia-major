import React from 'react';
import { useTranslation } from 'react-i18next';
import { useNeteaseAudioUnblock } from '../../../../../hooks/useNeteaseAudioUnblock';
import { Reveal, Row, Status, Toggle } from '../../kit';
import { O } from './options';

// src/components/modal/settings/pages/integration/NeteaseUnblockRow.tsx
// 内置音源（网易云的第三方音源替换）：登录后网易自己给不出地址的歌由内置的 UnblockNeteaseMusic
// 从第三方音源取址。开关与计数在主进程（换源发生在请求管线里），这里只读状态、发切换。
// 桌面应用独有：网页版没有那条管线。

const NeteaseUnblockRow: React.FC = () => {
    const { t } = useTranslation();
    // 只在桌面应用里画这一行（调用点的 isElectron 已经挡过一次），这里按桌面处理。
    const { neteaseUnblockStatus, setNeteaseUnblockEnabled } = useNeteaseAudioUnblock({ isElectronWindow: true });
    const enabled = neteaseUnblockStatus.enabled;

    return (
        <>
            <Row option={O.neteaseUnblock} hint={t('options.neteaseUnblockDesc')}>
                {enabled && (
                    <Status tone={neteaseUnblockStatus.available ? 'ok' : 'warn'}>
                        {neteaseUnblockStatus.available
                            ? t('options.neteaseUnblockReady')
                            : t('options.neteaseUnblockUnavailable')}
                    </Status>
                )}
                <Toggle checked={enabled} onChange={(next: boolean) => void setNeteaseUnblockEnabled(next)} />
            </Row>
            <Reveal when={enabled}>
                <Row
                    sub
                    label={(
                        <span>
                            {t('options.neteaseUnblockReplacements')}: {neteaseUnblockStatus.replacements}
                            {neteaseUnblockStatus.misses > 0 && (
                                <> · {t('options.neteaseUnblockMisses')}: {neteaseUnblockStatus.misses}</>
                            )}
                            {neteaseUnblockStatus.lastSource && (
                                <> · {t('options.neteaseUnblockLastSource')}: {neteaseUnblockStatus.lastSource}</>
                            )}
                        </span>
                    )}
                />
            </Reveal>
            <Reveal when={enabled && Boolean(neteaseUnblockStatus.lastError)}>
                <Row sub label={<Status tone="error">{neteaseUnblockStatus.lastError}</Status>} />
            </Reveal>
        </>
    );
};

export default NeteaseUnblockRow;
