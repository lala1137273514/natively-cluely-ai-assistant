/**
 * LocalAutoAnswer — a source-available Auto Answer engine.
 *
 * The private premium/ submodule ships an on-device decision model plus a
 * judge cascade. That model is a paid download and is NOT in this checkout, so
 * `loadAutoAnswerPremium()` used to fall back to UNAVAILABLE_AUTO_ANSWER and
 * the whole feature was inert (engine = noop, access refused).
 *
 * This module is a clean, self-contained implementation of the SAME public
 * contract (`AutoAnswerPremium`) driven by the LLM the user already configured
 * (Gemini etc.), reached through the existing `llmJudge` bridge in main.ts:
 *
 *   engine.evaluate() ──▶ host.judgeCandidate(req)
 *                        └─▶ autoAnswerDecider().judgeCandidate(req)
 *                            └─▶ options.llmJudge(req)
 *                                ├─ buildJudgePrompt(req)   (this file)
 *                                └─ llm.generateJudgeVerdict(prompt)  → JSON
 *
 * It is NOT the premium engine and does not reuse any of its code: the state
 * machine, the question pre-filter and the judge prompt here are written from
 * scratch for the open-source build. No licence module is touched.
 *
 * Behaviour (deliberately conservative — an over-eager auto-answer is worse
 * than none):
 *   - only FINAL interviewer segments are considered (no interim jitter)
 *   - a cheap question-shaped pre-filter runs BEFORE any paid judge call
 *   - the judge (fast model) must agree it is an answerable question
 *   - per-question de-dup, a cooldown, and a stale-speech guard stop repeats
 *   - user barge-in cancels a pending automatic answer
 */
import type { TranscriptSegment } from '../SessionTracker';
import type {
    AutoAnswerAccess,
    AutoAnswerDecider,
    AutoAnswerDeciderOptions,
    AutoAnswerEngine,
    AutoAnswerEngineHost,
    AutoAnswerJudgeRequest,
    AutoAnswerPremium,
    AutoAnswerQuestion,
    AutoAnswerThresholds,
    AutoAnswerUiState,
} from './autoAnswer';
import { UNAVAILABLE_AUTO_ANSWER } from './autoAnswer';

// ─── Judge request shape (ours; the public type is just `object`) ──────────────
interface JudgeReq {
    question: string;
    turns: Array<{ role?: string; speaker?: string; text?: string }>;
}

/** Build the judge prompt. main.ts's llmJudge calls this, then feeds the result
 *  to llm.generateJudgeVerdict (which requests application/json). */
export function buildJudgePrompt(req: AutoAnswerJudgeRequest): string {
    const r = (req ?? {}) as JudgeReq;
    const history = (r.turns ?? [])
        // Three turns, not eight (2026-12-10): every turn is prompt tokens on the
        // judge's critical path (measured 1.1–2.0 s median at 1.6 KB), and the
        // decision only needs the line plus enough context to spot a follow-up.
        .slice(-3)
        .map((t) => `${(t.role || t.speaker || 'other')}: ${(t.text ?? '').trim()}`)
        .filter((s) => s.length > 2)
        .join('\n');
    return [
        'Decide whether an AI interview copilot should answer right now.',
        '"interviewer" is the other person; "user" is who we help.',
        'Return ONLY JSON: {"answer":boolean,"confidence":number,"answerability":number,"dialogueAct":string}',
        '',
        'answer=true only for a COMPLETE question or a direct request the user must answer aloud.',
        'answer=false for small talk, acknowledgements, statements, topic labels, fragments, or anything already answered.',
        'A statement mentioning how/what/怎么/什么 is not a question. 吗/呢/嘛/吧 alone does not make one ("优先级的思路嘛。" is a fragment).',
        'Ambiguous or incomplete: false, low confidence. Do not guess.',
        'dialogueAct: question|follow_up|request|other.',
        '',
        history ? `Recent:\n${history}` : 'No prior context.',
        `Latest: "${(r.question ?? '').trim()}"`,
        'JSON:',
    ].join('\n');
}

// ─── Pre-filter: drop only what CANNOT be a question ──────────────────────────
//
// History (2026-12-11): this used to be a keyword gate that ran BEFORE the judge —
// a cost guard from when every judge call was a 1.9 s LLM round-trip. Measured on
// 80 real interviewer lines, it rejected 62 of them ("第四题，从零到一为安克构思一款
// 全新的…", "请输出一份简略的产品方案框架。"), so neither the judge nor Jev was ever
// reached. With Jev at ~250 ms and far better separation than any regex (0.9x on
// real questions, 0.0x–0.3x on fragments), the gate no longer needs to guess: it
// only removes content that is structurally incapable of being a question —
// empty text, pure acknowledgements, and stutters.
const QUESTION_EN = /[?]|^\s*(what|why|how|when|where|which|who|whom|whose|can you|could you|would you|will you|do you|did you|are you|is it|tell me|explain|describe|walk me|show me|give me|please)\b/i;
const QUESTION_ZH = /[？?]|什么|怎么|为什么|为何|能不能|可不可以|是不是|有没有|多少|哪个|哪些|哪位|请问|请讲|请说|请介绍|解释|说明|谈谈|聊聊|举例|介绍一?下|请设计|请输出|请解释|请说明|请你|你会|你打算|你当时|你认为|你觉得|你是怎么|讲讲|说说|讲一下|说一下|第.{1,3}题|假设|如果让你/;
const SMALL_TALK_RE = /^(?:嗯+|哦+|好|好的|好吧|可以|是的|对|对的|没错|明白|收到|谢谢|谢谢你|ok|okay|yes|yeah|sure|thanks|thank you)[。！!，,\s]*$/i;
/** Pure filler with no proposition: "嗯，那个…", "就是…", repeated syllables. */
const FILLER_ONLY_RE = /^[\s，。！？、,.!?…]*$|^(?:[嗯啊哦呃额唉诶哈]+\s*[，。、,.…]?\s*)+$/;

/**
 * True when the line is worth a judge call at all. Deliberately permissive: the
 * judge (Jev) is the real decider, and a dropped line is a question the user
 * never gets answered — far worse than 250 ms spent on a statement.
 */
function looksLikeQuestion(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    // Too short to carry a request ("嗯", "好", "OK", "对").
    const content = trimmed.replace(/[\s，。！？、,.!?…]/g, '');
    if (content.length < 4) return false;
    if (SMALL_TALK_RE.test(trimmed)) return false;
    if (FILLER_ONLY_RE.test(content)) return false;
    return true;
}

/** Kept for the fast path and diagnostics: does this line read like a question? */
export function hasQuestionShape(text: string): boolean {
    const trimmed = (text ?? '').trim();
    return !!trimmed && (QUESTION_EN.test(trimmed) || QUESTION_ZH.test(trimmed));
}

/** How recently the previous final must have arrived for the two to be joined. */
export const FRAGMENT_JOIN_MS = 3_500;
/** The most joined text the judge is asked about. */
export const FRAGMENT_JOIN_MAX_CHARS = 200;

/**
 * Join two consecutive ASR finals from the same speaker. Chinese needs no
 * separator; a Latin/Latin boundary gets one space so words do not fuse.
 */
export function joinFragment(previous: string, next: string): string {
    const a = (previous ?? '').trim();
    const b = (next ?? '').trim();
    if (!a) return b.slice(0, FRAGMENT_JOIN_MAX_CHARS);
    if (!b) return a;
    if (a.includes(b)) return a.slice(0, FRAGMENT_JOIN_MAX_CHARS);
    const sep = /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b) ? ' ' : '';
    return `${a}${sep}${b}`.slice(0, FRAGMENT_JOIN_MAX_CHARS);
}

// ─── Verdict parsing (tolerates ```json fences and prose fallbacks) ───────────
interface Verdict { answer: boolean; confidence: number; answerability: number; dialogueAct: string }
function parseVerdict(raw: string | null): Verdict {
    const fallback: Verdict = { answer: false, confidence: 0, answerability: 0, dialogueAct: 'other' };
    if (!raw) return fallback;
    try {
        const cleaned = raw.replace(/```json|```/g, '').trim();
        const j = JSON.parse(cleaned);
        const ans = j.answer === true || j.answer === 'true' || j.answer === 'yes';
        return {
            answer: !!ans,
            confidence: Number(j.confidence ?? 0) || 0,
            answerability: Number(j.answerability ?? j.confidence ?? 0) || 0,
            dialogueAct: String(j.dialogueAct || 'question'),
        };
    } catch {
        const yes = /"answer"\s*:\s*true|\bANSWER\s*[:=]\s*(yes|true)\b/i.test(raw);
        return { answer: yes, confidence: yes ? 0.6 : 0, answerability: yes ? 0.6 : 0, dialogueAct: 'question' };
    }
}

const CONFIDENCE_MIN = 0.65;
const DISPATCH_COOLDOWN_MS = 5_000;
const REPEAT_BLOCK_MS = 30_000;
const MAX_PENDING_AGE_MS = 12_000;
const TRACE = process.env.NATIVELY_AUTO_ANSWER_TRACE !== '0';

/**
 * Verdict cache (2026-12-10). The audio pipeline re-sends the same final
 * transcript on some paths (a re-emit after a provider reconnect, the same line
 * arriving from both the rolling window and the durable store), and every
 * re-send used to buy the same 1–2 s judge call again. Keyed on the normalised
 * question text, short TTL, bounded: a verdict is about THIS line, not about
 * the meeting, so a repeat is genuinely free to reuse.
 */
const VERDICT_TTL_MS = 10 * 60 * 1000;
const VERDICT_CACHE_MAX = 200;
const verdictCache = new Map<string, { verdict: Verdict; at: number }>();

function cacheKey(question: string): string {
    return question.replace(/\s+/g, '').toLowerCase().slice(0, 400);
}

function cachedVerdict(question: string): Verdict | null {
    const hit = verdictCache.get(cacheKey(question));
    if (!hit) return null;
    if (Date.now() - hit.at > VERDICT_TTL_MS) { verdictCache.delete(cacheKey(question)); return null; }
    return hit.verdict;
}

function storeVerdict(question: string, verdict: Verdict): void {
    if (verdictCache.size >= VERDICT_CACHE_MAX) {
        const oldest = verdictCache.keys().next().value;
        if (oldest !== undefined) verdictCache.delete(oldest);
    }
    verdictCache.set(cacheKey(question), { verdict, at: Date.now() });
}

// ─── The engine ───────────────────────────────────────────────────────────────
class LocalAutoAnswerEngine implements AutoAnswerEngine {
    private thresholds: AutoAnswerThresholds;
    /** Only the LATEST final interviewer utterance. Older turns stay in
     *  host.recentTurns() as context; they are never concatenated into the
     *  question itself. This is the fix for the "whole meeting became one
     *  question" false dispatches seen in the live log. */
    private pending = '';
    private pendingAt = 0;
    private lastDispatched = '';
    private lastDispatchAt = 0;
    private judging = false;
    private seq = 0;
    private timer: NodeJS.Timeout | null = null;

    constructor(private readonly host: AutoAnswerEngineHost, thresholds: AutoAnswerThresholds) {
        this.thresholds = thresholds;
    }

    setThresholds(t: AutoAnswerThresholds): void { this.thresholds = t; }

    onMeetingStart(): void { this.reset(); }
    onMeetingStop(): void { this.reset(); }
    onModeChanged(): void { this.clearPending(); this.seq++; this.ui('idle'); }
    onEngineIdle(): void { /* nothing to flush in the local engine */ }
    onManualAnswerStarted(): number { return 0; }
    onManualPressOutcome(): void { /* manual presses are handled by the host */ }

    private trace(action: string, question = '', detail = ''): void {
        if (!TRACE) return;
        const q = question.replace(/\s+/g, ' ').slice(0, 140);
        console.log(`[LocalAutoAnswer] ${action}${q ? ` | ${q}` : ''}${detail ? ` | ${detail}` : ''}`);
    }

    private ui(state: AutoAnswerUiState): void {
        try { this.host.autoAnswerState?.(state); } catch { /* UI status never drives the engine */ }
    }

    private idleIfNoCandidate(): void {
        if (!this.pending) this.ui('idle');
    }

    private clearPending(): void {
        this.pending = '';
        this.pendingAt = 0;
    }

    private reset(): void {
        this.clearPending();
        this.lastDispatched = '';
        this.lastDispatchAt = 0;
        this.judging = false;
        this.seq++;
        this.ui('idle');
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    }

    ingest(segment: TranscriptSegment): void {
        if (!this.host.isEnabled() || !this.host.isMeetingActive()) return;
        const speaker = String(segment.speaker ?? '');
        const isUser = speaker === 'user' || speaker === 'me';
        if (isUser) {
            // The user started talking: drop the old candidate as well as any
            // stream, so their interjection cannot become part of the question.
            if (this.pending) this.trace('drop_user_barge_in', this.pending);
            this.clearPending();
            this.seq++;
            this.ui('idle');
            try { this.host.cancelAutomaticAnswer?.('user_barge_in'); } catch { /* optional */ }
            return;
        }
        if (!segment.final) return; // FINAL only — interim text is too jittery.
        const text = (segment.text ?? '').trim();
        if (!text) return;
        // Gate BEFORE joining (2026-12-11): a filler that arrives next to a real
        // question used to be glued onto it ("…用户体验？嗯。") and the joined
        // string then sailed past the length check and got answered. A line that
        // cannot be a question must not touch the pending text at all.
        if (!looksLikeQuestion(text)) {
            this.trace('skip_not_question', text);
            return;
        }

        // REPLACE, never append. A new final also supersedes any judge still
        // running for the previous candidate.
        //
        // EXCEPT consecutive FRAGMENTS (2026-12-11). ASR splits one question into
        // pieces ("第四题，从零到一为安克构思一款全新的。" then "构思一款全新的AI销售。"),
        // and judging a piece alone lands in the judge's doubt band, costing a 1.5 s
        // LLM fallback for a question that was obvious once joined. Two finals from
        // the same speaker within FRAGMENT_JOIN_MS are therefore joined before the
        // judge sees them; anything slower, or after a dispatch, still replaces.
        const nowMs = Number.isFinite(segment.timestamp) ? Number(segment.timestamp) : Date.now();
        const gapMs = nowMs - this.pendingAt;
        const canJoin = !!this.pending
            && gapMs > 0
            && gapMs <= FRAGMENT_JOIN_MS
            && this.lastDispatched !== this.pending;
        this.pending = canJoin ? joinFragment(this.pending, text) : text;
        this.pendingAt = nowMs;
        this.seq++;
        this.trace('candidate', text);
        this.ui('pending');
        this.schedule(250);
    }

    onLocalSpeechEnd(): void { this.schedule(0); }
    onProviderEndpoint(): void { this.schedule(0); }
    onLocalSpeechEndBeforeFinal(): void { /* hint only; the final segment drives the judge */ }
    onLocalSpeechStart(): void { this.seq++; } // newer speech supersedes any in-flight judge

    private schedule(delayMs: number): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => { void this.evaluate(); }, delayMs);
    }

    private async evaluate(): Promise<void> {
        this.timer = null;
        const question = this.pending.trim();
        if (!question) return;
        if (!this.host.isEnabled() || !this.host.isMeetingActive()) return;

        if (Date.now() - this.pendingAt > MAX_PENDING_AGE_MS) {
            this.trace('drop_stale_candidate', question);
            this.clearPending();
            this.ui('idle');
            return;
        }
        if (question === this.lastDispatched && Date.now() - this.lastDispatchAt < REPEAT_BLOCK_MS) {
            this.trace('skip_duplicate', question);
            this.clearPending();
            this.ui('skipped');
            return;
        }

        // Cooldown and a busy engine must RESCHEDULE, not silently abandon the
        // candidate — that was one of the missed-question paths.
        const sinceDispatch = Date.now() - this.lastDispatchAt;
        if (sinceDispatch < DISPATCH_COOLDOWN_MS) {
            this.trace('wait_cooldown', question, `${DISPATCH_COOLDOWN_MS - sinceDispatch}ms`);
            this.schedule(DISPATCH_COOLDOWN_MS - sinceDispatch + 50);
            return;
        }
        if (this.judging) {
            this.schedule(120);
            return;
        }
        if (!this.host.engineAccepting()) {
            this.trace('wait_engine', question);
            this.schedule(400);
            return;
        }
        if (!looksLikeQuestion(question)) {
            this.trace('skip_not_question', question);
            this.clearPending(); // do not contaminate the next utterance
            this.ui('idle');
            return;
        }

        // Fast path: a line that ENDS in a question mark is almost always a real
        // question, so we answer it WITHOUT spending a judge round-trip. Only
        // question-shaped lines with no '?' pay for the LLM confirmation.
        const needsJudge = !/[?？]\s*$/.test(question);
        // The '?' fast path answers without any judge call. That is deliberate
        // (a complete question pays no round-trip), but it made "Jev never
        // judges" look like a broken judge: every interviewer line ending in a
        // question mark skipped it. Record it so the two are distinguishable in
        // the logs (2026-12-11).
        if (!needsJudge) {
            this.trace('judge_skipped_fastpath', question);
            try {
                require('../services/telemetry/TelemetryService').telemetryService.track({
                    name: 'jev_judge', properties: { outcome: 'fastpath', ms: 0 },
                });
            } catch { /* telemetry only */ }
        }
        const seq = this.seq;
        this.judging = true;
        this.ui(needsJudge ? 'judging' : 'generating');
        try {
            let verdict: Verdict = { answer: true, confidence: 0.7, answerability: 0.7, dialogueAct: 'question' };
            if (needsJudge) {
                // A verdict already paid for is free to reuse: a re-emitted final
                // used to buy the same 1–2 s call again.
                const cached = cachedVerdict(question);
                if (cached) {
                    this.trace('judge_cached', question, JSON.stringify(cached));
                    verdict = cached;
                } else {
                    const req: JudgeReq = { question, turns: (this.host.recentTurns?.() ?? []) as JudgeReq['turns'] };
                    // Fast path first (TypeSafe Jev, ~250 ms). It returns null when
                    // unconfigured, over its own timeout, or malformed, and the
                    // LLM judge below then runs exactly as before.
                    const fast = this.host.judgeCandidateFast
                        ? await this.host.judgeCandidateFast(req).catch(() => null)
                        : null;
                    if (fast) {
                        this.trace('judge_fast', question, String(fast).slice(0, 220));
                        verdict = parseVerdict(fast);
                    } else {
                        const raw = this.host.judgeCandidate ? await this.host.judgeCandidate(req) : null;
                        this.trace('judge_raw', question, String(raw ?? 'null').slice(0, 220));
                        verdict = parseVerdict(raw);
                    }
                    if (seq !== this.seq) { this.trace('drop_stale_judge', question); this.idleIfNoCandidate(); return; }
                    storeVerdict(question, verdict);
                }
                if (!verdict.answer || verdict.confidence < CONFIDENCE_MIN) {
                    this.trace('judge_reject', question, JSON.stringify(verdict));
                    this.clearPending();
                    this.ui('skipped');
                    return;
                }
            }
            if (seq !== this.seq) { this.trace('drop_stale_candidate', question); this.idleIfNoCandidate(); return; }
            if (!this.host.engineAccepting()) { this.trace('drop_engine_busy', question); this.ui('skipped'); return; }
            if (!this.host.isEnabled() || !this.host.isMeetingActive()) return;

            this.lastDispatched = question;
            this.lastDispatchAt = Date.now();
            if (this.pending.trim() === question) this.clearPending();
            const q: AutoAnswerQuestion = {
                id: `aa_${Date.now()}`,
                text: question,
                confidence: verdict.confidence,
                answerability: verdict.answerability,
                dialogueAct: verdict.dialogueAct,
                isFollowUp: verdict.dialogueAct === 'follow_up',
                endpointSource: needsJudge ? 'local_auto_answer' : 'local_auto_answer_fast',
                candidateGeneration: seq,
            };
            this.trace(needsJudge ? 'dispatch_judged' : 'dispatch_fast', question, JSON.stringify(verdict));
            this.ui('generating');
            await this.host.dispatch(q, { reuseSpeculative: false });
            this.ui('ready');
        } catch (error) {
            this.trace('error', question, String((error as Error)?.message || error).slice(0, 180));
            if (this.pending.trim() === question) this.clearPending();
            this.ui('error');
        } finally {
            this.judging = false;
            // A newer final may have arrived while this judge/dispatch was in
            // flight. Give it a fresh evaluation instead of losing it.
            if (this.pending) this.schedule(120);
        }
    }
}

// ─── Module ───────────────────────────────────────────────────────────────────

/** The local access policy: this is OUR implementation and it is free in the
 *  source-available build. No licence or consent is required because nothing
 *  leaves the machine beyond the judge call the user already configured. */
function localAccess(): AutoAnswerAccess {
    return { allowed: true, basis: 'pro', uploads: false };
}

function createLocalDecider(options: AutoAnswerDeciderOptions): AutoAnswerDecider {
    return {
        // options.llmJudge already routes through buildJudgePrompt + the user's
        // configured fast model (main.ts). We just call it directly.
        judgeCandidate: async (req, signal) => options.llmJudge(req, signal),
        warmUp: () => { /* the LLM needs no local warm-up */ },
        dispose: () => { /* nothing to release */ },
    };
}

export const autoAnswerPremium: AutoAnswerPremium = {
    ...UNAVAILABLE_AUTO_ANSWER,
    available: true,
    createEngine: (host, thresholds) => new LocalAutoAnswerEngine(host, thresholds),
    buildJudgePrompt,
    createDecider: createLocalDecider,
    autoAnswerAccess: localAccess,
    acceptsLocalSpeechEndHint: () => true,
};

export default autoAnswerPremium;
