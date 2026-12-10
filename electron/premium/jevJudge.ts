/**
 * JevJudge — TypeSafe's System One model as the Auto Answer judge.
 *
 * WHY: the Gemini judge costs 1.1–2.4 s per decision on the critical path
 * before any answer token is produced. TypeSafe's `jev-latest` is a
 * classification-only model (yes/no, choice, score) rather than a chat model,
 * so it answers the same question in ~220–480 ms measured on this machine
 * (8/8 correct on the project's own judge cases, including the Chinese
 * fragment that the Gemini judge wrongly let through at 0.9).
 *
 * The API is NOT OpenAI-shaped:
 *
 *   POST https://api.typesafe.ai/v1/systemone
 *   { "model": "jev-latest",
 *     "state": { ...content the questions refer to... },
 *     "questions": {
 *        "should_answer": { "type": "noul",   "instructions": "..." },
 *        "act":           { "type": "choice", "instructions": "...",
 *                           "criteria": { "question": "...", "other": "..." } } } }
 *
 *   { "answers": { "should_answer": { "noul": 0.68 },
 *                  "act": { "choice": "question", "confidence": 0.9 } } }
 *
 * Everything here is failure-tolerant by design: any network error, timeout,
 * missing key or unexpected shape returns null, and the caller falls back to
 * the existing Gemini judge. Auto Answer must never stop working because a
 * second opinion was unavailable.
 */

export interface JevJudgeRequest {
    question: string;
    turns?: Array<{ role?: string; speaker?: string; text?: string }>;
}

export interface JevVerdict {
    answer: boolean;
    confidence: number;
    answerability: number;
    dialogueAct: string;
}

export const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-latest';
/** Past this the caller's fallback is cheaper than waiting. */
export const JEV_TIMEOUT_MS = 1_200;
/**
 * Trust thresholds, asymmetric on purpose (owner, 2026-12-10: Jev's mistakes
 * were FALSE NEGATIVES — it said "don't answer" on real questions, and a lost
 * answer is worse than a slow one).
 *
 *   p >= JEV_TRUST_YES       → YES, act it
 *   p <= JEV_TRUST_NO        → NO, act it
 *   anything between         → null, i.e. hand it to the LLM judge
 *
 * The NO bar is far stricter than the YES bar: Jev must be almost certain a
 * line is not a question before we drop it.
 */
export const JEV_TRUST_YES = 0.82;
export const JEV_TRUST_NO = 0.15;

const ACT_CHOICES: Record<string, string> = {
    question: 'a complete question that expects an answer',
    follow_up: 'a follow-up question about the topic already under discussion',
    request: 'a direct request to do or say something',
    other: 'small talk, an acknowledgement, a statement, a topic label, or an unfinished fragment',
};

/** The request body for one decision. Exported for tests. */
export function buildJevJudgeBody(req: JevJudgeRequest): Record<string, unknown> {
    const history = (req.turns ?? [])
        .slice(-3)
        .map((t) => String(t?.text ?? '').trim())
        .filter((s) => s.length > 2);
    return {
        model: JEV_MODEL,
        state: {
            latest_line: String(req.question ?? '').trim(),
            recent_lines: history,
            context:
                'A live interview or meeting. "latest_line" is what the other person just said to the user '
                + 'an AI copilot is helping. Decide whether the user must answer it out loud right now.',
        },
        questions: {
            should_answer: {
                type: 'noul',
                instructions:
                    'The latest line is a complete question or a direct request that the user is expected '
                    + 'to answer out loud right now. Small talk, acknowledgements, statements, topic labels, '
                    + 'unfinished fragments and anything already answered are not.',
            },
            act: {
                type: 'choice',
                instructions: 'What kind of turn is the latest line?',
                criteria: ACT_CHOICES,
            },
        },
    };
}

/** Map the API's answers onto the verdict shape the local engine already uses. */
export function verdictFromJevResponse(json: unknown): JevVerdict | null {
    const answers = (json as { answers?: Record<string, any> })?.answers;
    if (!answers) return null;
    const probability = Number(answers.should_answer?.noul);
    if (!Number.isFinite(probability)) return null;
    const act = answers.act?.choice;
    const dialogueAct = typeof act === 'string' && act ? act : 'other';
    return {
        // The yes flag is provisional: judgeWithJev applies the asymmetric
        // trust bands (JEV_TRUST_YES / JEV_TRUST_NO) on top of it.
        answer: probability >= JEV_TRUST_YES,
        // `noul` is a probability, not a confidence: distance from 0.5 is what
        // says how sure it is. 0.68 → 0.36, 0.09 → 0.82.
        confidence: Math.min(1, Math.abs(probability - 0.5) * 2),
        // Answerability tracks the yes-probability directly: a line that is not
        // a question is not answerable either.
        answerability: probability,
        dialogueAct,
    };
}

/**
 * A live line's yes-probability, for diagnostics. Returns null when Jev is off,
 * unreachable, or unconfigured — the same shape judgeWithJev reports.
 */
export function jevIsConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
    return !!jevApiKeyFromEnv(env) && (env.NATIVELY_JEV_JUDGE || '').toLowerCase() !== 'off';
}

/** Read the key from the environment. '' when unset. */
export function jevApiKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string {
    return String(env.NATIVELY_TYPESAFE_API_KEY ?? '').trim();
}

/**
 * Ask Jev. Resolves null on anything other than a usable verdict: no key,
 * timeout, HTTP error, malformed body. Never throws, never rejects.
 */
export async function judgeWithJev(
    req: JevJudgeRequest,
    opts: { apiKey?: string; timeoutMs?: number; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<JevVerdict | null> {
    const apiKey = (opts.apiKey ?? jevApiKeyFromEnv()).trim();
    if (!apiKey) return null;
    const question = String(req?.question ?? '').trim();
    if (!question) return null;

    const doFetch = opts.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? JEV_TIMEOUT_MS);
    const onExternalAbort = () => controller.abort();
    opts.signal?.addEventListener('abort', onExternalAbort);
    try {
        const res = await doFetch(JEV_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(buildJevJudgeBody({ question, turns: req.turns })),
            signal: controller.signal,
        });
        if (!res.ok) return null;
        const verdict = verdictFromJevResponse(await res.json());
        if (!verdict) return null;
        // Asymmetric trust (2026-12-10). Jev's measured failures were FALSE
        // NEGATIVES — a real question scored low and was dropped — so a "no" is
        // only acted on when Jev is nearly certain. Everything in between returns
        // null and the LLM judge decides, which costs 1–2 s but does not lose the
        // answer.
        //
        // This is the ONE decision rule. An earlier doubt band, an act gate and a
        // post-hoc "overruled by the slow judge" retry were removed the same day:
        // on 18 realistic ASR lines they never fired, because these two bands
        // already cover both directions.
        const probability = verdict.answerability;
        if (probability >= JEV_TRUST_YES) return { ...verdict, answer: true };
        if (probability <= JEV_TRUST_NO) return { ...verdict, answer: false };
        return null;
    } catch {
        return null;
    } finally {
        clearTimeout(timeout);
        opts.signal?.removeEventListener('abort', onExternalAbort);
    }
}