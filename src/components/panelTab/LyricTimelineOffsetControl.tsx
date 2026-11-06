import React from 'react';
import { RotateCcw, ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useDebouncedFocusSync } from '../../hooks/useDebouncedFocusSync';
import {
    LYRIC_TIMELINE_OFFSET_STEP_MS,
    parseLyricTimelineOffsetInput,
    stepLyricTimelineOffset,
} from './lyricTimelineOffset';

// src/components/panelTab/LyricTimelineOffsetControl.tsx

type LyricTimelineOffsetControlProps = {
    offsetMs: number;
    onOffsetChange: (offsetMs: number) => void;
    isDaylight: boolean;
};

const LyricTimelineOffsetControl: React.FC<LyricTimelineOffsetControlProps> = ({
    offsetMs,
    onOffsetChange,
    isDaylight,
}) => {
    const { t } = useTranslation();
    const [localOffsetMs, setLocalOffsetMs] = useDebouncedFocusSync(offsetMs, onOffsetChange, 20);
    // 输入框自己持有一份文本：输到一半（空、只有负号）时不能把中间态当成 0 提交。
    const [inputValue, setInputValue] = React.useState(localOffsetMs.toString());

    // 外部改了值（换歌、重置、同步自别处）就跟着刷新；输入框正在编辑时以它自己的文本为准。
    const isEditingRef = React.useRef(false);
    React.useEffect(() => {
        if (isEditingRef.current) return;
        setInputValue(localOffsetMs.toString());
    }, [localOffsetMs]);

    const commitInput = (text: string) => {
        const parsed = parseLyricTimelineOffsetInput(text);
        if (parsed.kind !== 'value') return;
        setLocalOffsetMs(parsed.value);
        // 夹过的值立刻回显，免得输入框停在越界的数字上。
        setInputValue(parsed.value.toString());
    };

    const settleInput = () => {
        isEditingRef.current = false;
        setInputValue(localOffsetMs.toString());
    };

    const buttonHover = isDaylight ? 'hover:bg-black/10 active:bg-black/15' : 'hover:bg-white/10 active:bg-white/15';
    const stepLabel = `${LYRIC_TIMELINE_OFFSET_STEP_MS}ms`;

    return (
        <div className="flex items-center justify-between md:pr-8">
            <div className="flex shrink-0 items-center gap-1">
                <label className="text-[11px] font-semibold opacity-50 uppercase tracking-wider">
                    {t('localMusic.lyricTimelineOffset')}
                </label>
                {localOffsetMs !== 0 && (
                    <button
                        type="button"
                        onClick={() => setLocalOffsetMs(0)}
                        className={`rounded-md p-1 opacity-80 transition-colors ${isDaylight ? 'hover:bg-black/10' : 'hover:bg-white/10'}`}
                        title={t('localMusic.resetLyricTimelineOffset')}
                    >
                        <RotateCcw size={12} />
                    </button>
                )}
            </div>
            <div className="flex items-center">
                <button
                    type="button"
                    onClick={() => setLocalOffsetMs(stepLyricTimelineOffset(localOffsetMs, -1))}
                    className={`p-1 rounded-md transition-colors opacity-70 hover:opacity-100 ${buttonHover}`}
                    title={`-${stepLabel}`}
                >
                    <ChevronLeft size={14} />
                </button>

                <div className="mx-0.5 flex w-20 items-center justify-center bg-transparent">
                    <input
                        type="number"
                        inputMode="numeric"
                        step={LYRIC_TIMELINE_OFFSET_STEP_MS}
                        value={inputValue}
                        onFocus={() => { isEditingRef.current = true; }}
                        onChange={(event) => {
                            const val = event.target.value;
                            setInputValue(val);
                            commitInput(val);
                        }}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                                commitInput(inputValue);
                                settleInput();
                                event.currentTarget.blur();
                                return;
                            }
                            if (event.key === 'Escape') {
                                settleInput();
                                event.currentTarget.blur();
                            }
                        }}
                        onBlur={settleInput}
                        className="w-11 min-w-0 bg-transparent py-0.5 text-right text-xs font-mono outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        // 方向键的步进来自上面的 step；可以直接键入数字，正数让歌词更晚出现。
                        title={t('localMusic.lyricTimelineOffsetHint')}
                        aria-label={t('localMusic.lyricTimelineOffset')}
                    />
                    <span className="text-[10px] opacity-50 ml-0.5 font-mono">ms</span>
                </div>

                <button
                    type="button"
                    onClick={() => setLocalOffsetMs(stepLyricTimelineOffset(localOffsetMs, 1))}
                    className={`p-1 rounded-md transition-colors opacity-70 hover:opacity-100 ${buttonHover}`}
                    title={`+${stepLabel}`}
                >
                    <ChevronRight size={14} />
                </button>
            </div>
        </div>
    );
};

export default LyricTimelineOffsetControl;
