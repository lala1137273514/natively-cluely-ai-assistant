import React, { useEffect, useRef } from 'react';

interface ChannelStatus {
    status: 'connected' | 'reconnecting' | 'failed' | 'awaiting-audio' | 'preparing';
    error?: string;
    provider?: string;
}

interface RollingTranscriptProps {
    /**
     * The interviewer's committed lines, oldest first. The bar shows the newest
     * INTERVIEWER_MAX_LINES and keeps the newest at the bottom (2026-12-10: the
     * owner asked for stacked lines instead of one long horizontal line).
     */
    lines?: string[];
    /** The interviewer's live partial, drawn under the committed lines. */
    partial?: string;
    /**
     * The user's own microphone: ONE line, newest only (same request). '' or
     * undefined hides it.
     */
    micLine?: string;
    /** Kept for callers that still pass a single merged string. */
    text?: string;
    isActive?: boolean;
    surfaceStyle?: React.CSSProperties;
    interviewerChannel?: ChannelStatus;
    microphoneChannel?: ChannelStatus;
}

/** How many interviewer lines the bar keeps on screen. */
export const INTERVIEWER_MAX_LINES = 3;
/** One visual row, in px — rows are single-line, so the block height is fixed. */
const ROW_PX = 26;

const RollingTranscript: React.FC<RollingTranscriptProps> = ({
    lines, partial, micLine, text, isActive = true, surfaceStyle,
    interviewerChannel, microphoneChannel,
}) => {
    const containerRef = useRef<HTMLDivElement>(null);

    const intStatus = interviewerChannel?.status ?? 'connected';
    const micStatus = microphoneChannel?.status ?? 'connected';
    // Active/normal whenever at least one channel is connected and neither is failed or reconnecting.
    // A silent mic awaiting audio (e.g. listening through headphones/Bluetooth) must not block
    // system/interviewer transcript readiness.
    const isNormal = (intStatus === 'connected' || micStatus === 'connected')
        && intStatus !== 'failed'
        && micStatus !== 'failed'
        && intStatus !== 'reconnecting'
        && micStatus !== 'reconnecting';
    const showTranscriptText = intStatus !== 'failed' && micStatus !== 'failed';
    const preparingMessage = intStatus === 'preparing'
        ? interviewerChannel?.error
        : micStatus === 'preparing'
        ? microphoneChannel?.error
        : undefined;

    const interviewerLines = (lines && lines.length ? lines : (text ? [text] : []))
        .filter((l) => !!l && !!l.trim())
        .slice(-INTERVIEWER_MAX_LINES);
    // The live partial replaces the last row rather than adding a fourth: the
    // block's height must never change, or the panel below it jumps on every
    // STT tick (owner, 2026-12-10).
    const livePartial = (partial ?? '').trim();
    const rows: string[] = livePartial
        ? [...interviewerLines.slice(0, INTERVIEWER_MAX_LINES - 1), livePartial]
        : interviewerLines;
    const mine = (micLine ?? '').trim();
    const nothing = rows.length === 0;

    // ONE rendered row per line (single line, ellipsised), so the bar is exactly
    // INTERVIEWER_MAX_LINES (+1 for the mic) rows tall at all times.
    const totalRows = INTERVIEWER_MAX_LINES + (mine ? 1 : 0);

    useEffect(() => {
        if (containerRef.current && showTranscriptText) {
            containerRef.current.scrollTop = containerRef.current.scrollHeight;
        }
    }, [rows.join('\n'), mine, showTranscriptText]);

    return (
        <div className="relative w-full">
            <div
                className="relative w-full overflow-hidden"
                style={{
                    maskImage: 'linear-gradient(to bottom, transparent 0%, black 22%, black 100%)',
                    WebkitMaskImage: 'linear-gradient(to bottom, transparent 0%, black 22%, black 100%)',
                }}
            >
                <div className="w-[90%] mx-auto pt-2">
                    <div
                        ref={containerRef}
                        className="overflow-hidden overlay-transcript-surface transition-all duration-500 text-right"
                        style={{ ...surfaceStyle, height: totalRows * ROW_PX }}
                        data-rows={totalRows}
                    >
                        {showTranscriptText && (
                            <div
                                className="flex flex-col justify-end text-[13px] italic leading-6 text-[var(--overlay-text-muted)]"
                                style={{ height: totalRows * ROW_PX }}
                            >
                                {/* The user's own microphone: one line, newest only. */}
                                {mine && (
                                    <span className="block truncate whitespace-nowrap opacity-55" title={mine} style={{ height: ROW_PX }}>
                                        {mine}
                                    </span>
                                )}
                                {rows.map((line, i) => (
                                    <span
                                        key={`${i}-${line.slice(0, 12)}`}
                                        title={line}
                                        className={`block truncate whitespace-nowrap text-right ${
                                            i === rows.length - 1 ? 'opacity-100' : 'opacity-50'
                                        }`}
                                        style={{ height: ROW_PX }}
                                    >
                                        {line}
                                    </span>
                                ))}
                                {nothing && <span className="block truncate opacity-70" style={{ height: ROW_PX }}>{preparingMessage || 'Listening…'}</span>}
                            </div>
                        )}
                    </div>
                    {isActive && isNormal && showTranscriptText && (
                        <div className="flex justify-end pr-1 pt-0.5">
                            <span className="w-[3px] h-[3px] bg-emerald-400/70 rounded-full animate-pulse" />
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

export default RollingTranscript;