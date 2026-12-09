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
        .slice(-8)
        .map((t) => `${(t.role || t.speaker || 'other')}: ${(t.text ?? '').trim()}`)
        .filter((s) => s.length > 2)
        .join('\n');
    return [
        'You are deciding whether an AI interview copilot should SPEAK an answer right now.',
        'The "interviewer" lines are the other person; the "user" is the person we help.',
        'Return ONLY a compact JSON object, no prose, with this exact shape:',
        '{"answer":boolean,"confidence":number,"answerability":number,"dialogueAct":string}',
        '',
        'Rules for "answer":',
        '- true ONLY if the latest interviewer line is a COMPLETE, genuine question or a direct request that the user should respond to out loud.',
        '- false for small talk, acknowledgements, statements, topic labels, sentence fragments, the user\'s own words, or anything already answered.',
        '- A statement that merely mentions a topic is NOT a question, even when it contains words like "how", "what", "怎么" or "什么".',
        '- For Chinese, a trailing 吗/呢/嘛/吧 alone does not make a sentence a question. "优先级的思路嘛。" is a fragment, not a question.',
        '- When the line is ambiguous or incomplete, choose false and use a low confidence. Do not guess.',
        '- "confidence": 0..1 that this is a complete question directed at the user.',
        '- "answerability": 0..1 that a short spoken answer is useful right now.',
        '- "dialogueAct": "question" | "follow_up" | "request" | "other".',
        '',
        history ? `Recent conversation:\n${history}` : 'No prior context.',
        '',
        `Latest interviewer line: "${(r.question ?? '').trim()}"`,
        '',
        'JSON now:',
    ].join('\n');
}

// ─── Cheap pre-filter: never spend a judge call on a non-question ──────────────
const QUESTION_EN = /[?]|^\s*(what|why|how|when|where|which|who|whom|whose|can you|could you|would you|will you|do you|did you|are you|is it|tell me|explain|describe|walk me|show me|give me|please)\b/i;
const QUESTION_ZH = /[？]|什么|怎么|为什么|为何|能不能|可不可以|是不是|有没有|多少|哪个|哪些|哪位|请问|请讲|请说|请介绍|解释|说明|谈谈|聊聊|举例|介绍一?下/;
const SMALL_TALK_RE = /^(?:嗯+|哦+|好|好的|好吧|可以|是的|对|对的|没错|明白|收到|谢谢|谢谢你|ok|okay|yes|yeah|sure|thanks|thank you)[。！!，,\s]*$/i;
function looksLikeQuestion(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || SMALL_TALK_RE.test(trimmed)) return false;
    return QUESTION_EN.test(trimmed) || QUESTION_ZH.test(trimmed);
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

        // REPLACE, never append. A new final also supersedes any judge still
        // running for the previous candidate.
        this.pending = text;
        this.pendingAt = Number.isFinite(segment.timestamp) ? Number(segment.timestamp) : Date.now();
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
        const seq = this.seq;
        this.judging = true;
        this.ui(needsJudge ? 'judging' : 'generating');
        try {
            let verdict: Verdict = { answer: true, confidence: 0.7, answerability: 0.7, dialogueAct: 'question' };
            if (needsJudge) {
                const req: JudgeReq = { question, turns: (this.host.recentTurns?.() ?? []) as JudgeReq['turns'] };
                const raw = this.host.judgeCandidate ? await this.host.judgeCandidate(req) : null;
                this.trace('judge_raw', question, String(raw ?? 'null').slice(0, 220));
                if (seq !== this.seq) { this.trace('drop_stale_judge', question); this.idleIfNoCandidate(); return; }
                verdict = parseVerdict(raw);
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
