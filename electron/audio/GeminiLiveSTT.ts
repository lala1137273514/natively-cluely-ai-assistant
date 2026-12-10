/**
 * GeminiLiveSTT — real-time transcription on Google's Live API
 * (`gemini-3.5-transcribe-live`), using the SAME Gemini API key that answers.
 *
 * Why this class exists (2026-12-09): the first Gemini ASR path added here was
 * batch (RestSTT + `gemini-3.5-transcribe`), which only transcribes a clip once
 * the clip is already 3-6 s long. Measured on a real meeting that reads as
 * "slow, and it keeps failing and reconnecting": every utterance waits for the
 * next flush, and every flush is a separate HTTPS request that can fail on its
 * own. The Live API removes both — one socket per meeting, tokens while the
 * person is still talking.
 *
 * The wire protocol (verified live before this was written):
 *   - `setup` carries the model and `inputAudioTranscription: {}`. That field is
 *     the whole trick: without it `gemini-3.5-transcribe-live` emits nothing but
 *     `generationComplete` for streamed audio. `responseModalities: ['TEXT']` is
 *     accepted by this model (the chat-live models reject TEXT outright with
 *     close 1007, which is why they cannot be used for ASR).
 *   - Audio goes up as `realtimeInput.mediaChunks[].{mimeType,data}` with
 *     `audio/pcm;rate=16000`, 16-bit LE mono, base64 — 100 ms per chunk.
 *   - The transcript comes back TWICE:
 *       `serverContent.interimInputTranscription.text` — the whole session's
 *       text so far, revised ~every 500 ms while speech continues;
 *       `serverContent.inputTranscription.text` — a final, but only once the
 *       audio stream ends, which never happens mid-meeting.
 *     So the final transcript lines have to be cut from the interim stream. The
 *     native VAD already tells us where a sentence ends (`notifySpeechEnded`),
 *     and that is the cut point: everything the interim stream grew past
 *     `consumedLen` becomes one final line. Measured: first word ~0.6 s after
 *     the audio for it was sent, sentence-accurate punctuation included.
 *
 * Latency note: this is a SECOND connection per speaker (interviewer + user),
 * which is what Deepgram/Soniox/ElevenLabs/OpenAI already do here.
 */

import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { streamingStttWsOptions } from './dnsHelpers';
import { safeDetachAndClose } from './wsSafeTeardown';

/** The dedicated streaming ASR model. The chat-live models are not usable:
 *  they only accept AUDIO output. */
const LIVE_MODEL = 'gemini-3.5-transcribe-live';

const WS_HOST = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/** Gemini Live expects 16 kHz mono PCM16. */
const TARGET_RATE = 16_000;
/** One `mediaChunks` entry = 100 ms @16k mono 16-bit. */
const CHUNK_BYTES = TARGET_RATE * 2 / 10;

/** Audio kept while the socket is still handshaking, so the first words of a
 *  meeting are not lost to connection setup (~1.1 s measured). */
const PREBUFFER_LIMIT_BYTES = TARGET_RATE * 2 * 10;

/** Live sessions have a server-side length cap. Recycle ours well before it,
 *  between utterances, so the cap never lands mid-sentence. */
const SESSION_RECYCLE_MS = 8 * 60 * 1000;

const FINAL_DEDUPE_MS = 1_500;

export interface GeminiLiveTranscript {
    text: string;
    isFinal: boolean;
    confidence: number;
}

export class GeminiLiveSTT extends EventEmitter {
    private apiKey: string;

    private inputSampleRate = 48_000;
    private numChannels = 1;

    private ws: WebSocket | null = null;
    private isActive = false;
    private isConnecting = false;
    /** setupComplete received: audio may be sent. */
    private sessionReady = false;
    private shouldReconnect = true;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempts = 0;
    private sessionStartedAt = 0;
    /** Set when the key itself was refused — reconnecting would just repeat it. */
    private keyRefused = false;

    /** 16 kHz mono PCM16 waiting to be sent (sender drains it in 100 ms units). */
    private outbox: Buffer = Buffer.alloc(0);
    private preBuffer: Buffer = Buffer.alloc(0);
    private carry: Buffer = Buffer.alloc(0);

    /** Whole-session text as the model last reported it. */
    private fullText = '';
    /** `fullText` with every whitespace removed — the alignment key.
     *
     *  Why whitespace matters here: the interim stream re-spaces Chinese as it
     *  revises, so "基于 哈希表的" arrives first and "基于哈希表的" a beat later.
     *  Comparing raw strings made that look like a rewrite, the prefix fell back
     *  to the last space, and the next final repeated "基于哈希表的". Normalised
     *  (whitespace-free) alignment keeps the cut points stable, and the raw text
     *  is what actually gets emitted. */
    private fullNorm = '';
    /** Non-whitespace characters already emitted as final. */
    private consumedNormCount = 0;
    /** The normalised prefix those finals covered, for detecting real rewrites. */
    private consumedNormText = '';
    private lastFinalText = '';
    private lastFinalAt = 0;
    /** Set when the service closed a turn (generationComplete/turnComplete):
     *  the next interim transcript begins a fresh cumulative string. */
    private turnBoundarySeen = false;

    constructor(apiKey: string) {
        super();
        this.apiKey = apiKey;
    }

    // ─── STTProvider surface (mirrors GoogleSTT / RestSTT / OpenAIStreamingSTT) ─

    public setApiKey(apiKey: string): void {
        if (apiKey === this.apiKey) return;
        this.apiKey = apiKey;
        // A new key on a socket that was refused: start over rather than stay dark.
        if (this.keyRefused) {
            this.keyRefused = false;
            this._reconnectNow('api-key-changed');
        }
    }

    public setSampleRate(rate: number): void {
        if (rate > 0) this.inputSampleRate = rate;
    }

    public setAudioChannelCount(count: number): void {
        if (count > 0) this.numChannels = count;
    }

    /** Gemini Live has no per-connection language field on this model; the
     *  language is inferred from the audio. Kept for interface parity. */
    public setRecognitionLanguage(_languageKey: string): void {}

    public setCredentials(_keyFilePath: string): void {}

    public start(): void {
        if (this.isActive) return;
        this.isActive = true;
        console.log(`[GeminiLive] Starting (${LIVE_MODEL})...`);
        this._connect();
    }

    public stop(): void {
        if (!this.isActive) return;
        this.isActive = false;
        this.shouldReconnect = false;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this._flushPending('stop');
        this._closeWs(false);
        this.sessionReady = false;
        console.log('[GeminiLive] Stopped');
    }

    public write(chunk: Buffer): void {
        if (!this.isActive) return;
        if (!chunk || chunk.length === 0) return;

        const pcm16k = this._toPcm16kMono(chunk);
        if (pcm16k.length === 0) return;

        if (!this.sessionReady) {
            // Handshake in progress: hold the audio so the opening words survive.
            this.preBuffer = Buffer.concat([this.preBuffer, pcm16k]);
            if (this.preBuffer.length > PREBUFFER_LIMIT_BYTES) {
                this.preBuffer = this.preBuffer.subarray(this.preBuffer.length - PREBUFFER_LIMIT_BYTES);
            }
            if (!this.ws && !this.isConnecting && this.shouldReconnect && !this.reconnectTimer) {
                this._connect();
            }
            return;
        }

        // Recycle between utterances rather than mid-sentence: the caller sends
        // silence as real audio, so a recycle here costs at most one frame.
        if (this.sessionStartedAt > 0 && Date.now() - this.sessionStartedAt > SESSION_RECYCLE_MS) {
            this._reconnectNow('session-recycle');
            return;
        }

        this.outbox = this.outbox.length ? Buffer.concat([this.outbox, pcm16k]) : pcm16k;
        this._drainOutbox();
    }

    /** Native VAD says the speaker stopped: this is the sentence boundary. */
    public notifySpeechEnded(): void {
        if (!this.isActive) return;
        this._flushPending('speech-ended');
    }

    /** True while un-finalized text is still buffered (drain waits on this). */
    public hasPendingWork(): boolean {
        return this._pendingText().length > 0;
    }

    /** Meeting is closing: emit whatever is left. */
    public finalize(): void {
        this._flushPending('finalize');
    }

    // ─── Socket lifecycle ───────────────────────────────────────────────────────

    private _connect(): void {
        if (!this.isActive || !this.shouldReconnect || this.keyRefused) return;
        if (this.ws || this.isConnecting) return;
        if (!this.apiKey) {
            this.emit('error', new Error('Missing Gemini API key for transcription'));
            return;
        }

        this.isConnecting = true;
        const url = `${WS_HOST}?key=${encodeURIComponent(this.apiKey)}`;
        const ws = new WebSocket(url, streamingStttWsOptions({}) as WebSocket.ClientOptions);
        this.ws = ws;

        ws.on('open', () => {
            if (this.ws !== ws) return;
            this.isConnecting = false;
            // The model, and the one field that makes this model emit text at
            // all. See the header comment.
            ws.send(JSON.stringify({
                setup: {
                    model: `models/${LIVE_MODEL}`,
                    generationConfig: { responseModalities: ['TEXT'] },
                    inputAudioTranscription: {},
                },
            }));
        });

        ws.on('message', (raw: WebSocket.RawData) => {
            if (this.ws !== ws) return;
            this._handleMessage(raw);
        });

        ws.on('error', (err: Error) => {
            if (this.ws !== ws) return;
            this.isConnecting = false;
            const text = String((err as Error)?.message || err);
            console.warn(`[GeminiLive] Socket error: ${text}`);
            if (/401|403|API key not valid|PERMISSION_DENIED|UNAUTHENTICATED/i.test(text)) {
                this.keyRefused = true;
                this.shouldReconnect = false;
            }
            this.emit('error', err);
        });

        ws.on('close', (code: number, reason: Buffer) => {
            if (this.ws !== ws) return;
            this.ws = null;
            this.isConnecting = false;
            this.sessionReady = false;
            // Whatever was said before the drop is still owed to the caller.
            this._flushPending('disconnected');
            if (code !== 1000 && code !== 1005) {
                console.warn(`[GeminiLive] Socket closed code=${code} reason=${String(reason || '').slice(0, 160)}`);
            }
            if (this.isActive && this.shouldReconnect && !this.keyRefused) {
                this._scheduleReconnect();
            }
        });
    }

    private _scheduleReconnect(): void {
        if (this.reconnectTimer || !this.isActive) return;
        this.reconnectAttempts += 1;
        const delay = Math.min(500 * Math.pow(2, this.reconnectAttempts - 1), 5_000);
        console.log(`[GeminiLive] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this._connect();
        }, delay);
    }

    private _reconnectNow(why: string): void {
        console.log(`[GeminiLive] Recycling socket (${why})`);
        this._closeWs(true);
        this.sessionReady = false;
        this.reconnectAttempts = 0;
        this._connect();
    }

    private _closeWs(allowReconnect: boolean): void {
        const ws = this.ws;
        this.ws = null;
        this.isConnecting = false;
        if (!ws) return;
        if (!allowReconnect) this.shouldReconnect = false;
        safeDetachAndClose(ws);
    }

    // ─── Protocol ───────────────────────────────────────────────────────────────

    private _handleMessage(raw: WebSocket.RawData): void {
        let msg: Record<string, unknown>;
        try {
            msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
            return;
        }

        if (msg.setupComplete) {
            this.sessionReady = true;
            this.sessionStartedAt = Date.now();
            this.reconnectAttempts = 0;
            console.log('[GeminiLive] Session ready — streaming audio');
            // Anything captured during the handshake goes out first.
            if (this.preBuffer.length) {
                this.outbox = Buffer.concat([this.outbox, this.preBuffer]);
                this.preBuffer = Buffer.alloc(0);
            }
            this._drainOutbox();
            return;
        }

        const serverContent = msg.serverContent as
            | {
                interimInputTranscription?: { text?: string };
                inputTranscription?: { text?: string };
                generationComplete?: boolean;
                turnComplete?: boolean;
            }
            | undefined;
        if (!serverContent) return;

        const interim = serverContent.interimInputTranscription?.text;
        if (typeof interim === 'string' && interim) {
            this._absorbInterim(interim);
        }

        const finalText = serverContent.inputTranscription?.text;
        if (typeof finalText === 'string' && finalText) {
            this._absorbInterim(finalText);
            this._flushPending('stream-final');
        }

        if (serverContent.generationComplete || serverContent.turnComplete) {
            // The service closed this turn. Everything it heard is owed to the
            // caller, and the NEXT interim transcript starts a new cumulative
            // string from zero — measured: after a 2 s pause the stream went
            // from "The candidate explained how a hash map brings the lookup"
            // to "and then".
            this._flushPending('turn-complete');
            this.turnBoundarySeen = true;
        }
    }

    /**
     * The interim transcript is the WHOLE session so far, not a delta, and the
     * model revises earlier words as more audio lands ("... time, and" →
     * "... time and"; in Chinese it also re-spaces and re-punctuates). Track it,
     * and pull the cut point back only when the model genuinely rewrote text we
     * already emitted — measured against the whitespace-free form so spacing
     * churn alone never causes a repeat.
     */
    private _absorbInterim(next: string): void {
        const norm = contentKey(next);

        if (this.turnBoundarySeen) {
            // New turn: the model restarts its cumulative text from nothing, so
            // the alignment must restart with it. This is the "eaten first
            // word" bug: the old code compared the new, shorter string against
            // the previous turn's consumed count, concluded everything was
            // already said, and never emitted the opening word of the sentence.
            this.consumedNormCount = 0;
            this.consumedNormText = '';
            this.turnBoundarySeen = false;
        }

        if (this.consumedNormCount > 0) {
            if (norm.length < this.consumedNormCount) {
                // Shorter WITHOUT a turn boundary: the model dropped words it
                // had already said. Re-align to the common prefix so the next
                // final cannot repeat them.
                const shared = commonPrefixLength(this.consumedNormText, norm);
                this.consumedNormCount = shared;
                this.consumedNormText = this.consumedNormText.slice(0, shared);
            } else {
                const head = norm.slice(0, this.consumedNormCount);
                if (head !== this.consumedNormText) {
                    const lcp = commonPrefixLength(this.consumedNormText, head);
                    if (lcp < this.consumedNormCount) {
                        this.consumedNormCount = lcp;
                        this.consumedNormText = head.slice(0, lcp);
                    }
                }
            }
        }
        this.fullText = next;
        this.fullNorm = norm;
    }

    private _pendingText(): string {
        if (this.fullNorm.length <= this.consumedNormCount) return '';
        const rawStart = rawIndexAfterNthContentChar(this.fullText, this.consumedNormCount);
        return this.fullText.slice(rawStart).trim();
    }

    private _flushPending(_trigger: string): void {
        const raw = this._pendingText();
        if (!raw) return;
        let pending = tidyCjkSpacing(raw);
        // A cut that lands exactly between two Latin words would otherwise glue
        // them together on the reader's side ("hash" + "map" → "hashmap",
        // "and" + "then" → "andthen"): the slice starts right after the last
        // consumed character, so the separating space is trimmed away here.
        // Put it back only for a Latin/Latin boundary — Chinese needs none.
        if (/[A-Za-z0-9]$/.test(this.lastFinalText) && /^[A-Za-z0-9]/.test(pending)) {
            pending = ` ${pending}`;
        }
        this.consumedNormCount = this.fullNorm.length;
        this.consumedNormText = this.fullNorm;

        const now = Date.now();
        if (pending === this.lastFinalText && now - this.lastFinalAt < FINAL_DEDUPE_MS) return;
        this.lastFinalText = pending;
        this.lastFinalAt = now;

        this.emit('transcript', {
            text: pending,
            isFinal: true,
            confidence: 1.0,
        } as GeminiLiveTranscript);
    }

    private _drainOutbox(): void {
        if (!this.sessionReady || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        while (this.outbox.length >= CHUNK_BYTES) {
            const chunk = this.outbox.subarray(0, CHUNK_BYTES);
            this.outbox = this.outbox.subarray(CHUNK_BYTES);
            this._sendAudio(chunk);
        }
    }

    private _sendAudio(pcm: Buffer): void {
        const ws = this.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        try {
            ws.send(JSON.stringify({
                realtimeInput: {
                    mediaChunks: [{
                        mimeType: `audio/pcm;rate=${TARGET_RATE}`,
                        data: pcm.toString('base64'),
                    }],
                },
            }));
        } catch (err) {
            console.warn('[GeminiLive] send failed:', (err as Error)?.message);
        }
    }

    // ─── Audio conversion ───────────────────────────────────────────────────────

    /**
     * Whatever the capture layer hands us (typically 48 kHz stereo 16-bit LE)
     * → 16 kHz mono 16-bit LE. Linear interpolation rather than decimation:
     * dropping samples costs consonants, and consonants are most of what a
     * transcript is graded on.
     */
    private _toPcm16kMono(chunk: Buffer): Buffer {
        const channels = Math.max(1, this.numChannels);
        const usable = chunk.length - (chunk.length % (2 * channels));
        if (usable <= 0) return Buffer.alloc(0);

        const frames = usable / (2 * channels);
        const mono = new Int16Array(frames);

        if (channels === 1) {
            for (let i = 0; i < frames; i++) mono[i] = chunk.readInt16LE(i * 2);
        } else {
            // Average the channels: on a laptop the far side is usually louder
            // in one channel than the other, and summing clips.
            for (let i = 0; i < frames; i++) {
                let acc = 0;
                for (let c = 0; c < channels; c++) acc += chunk.readInt16LE((i * channels + c) * 2);
                mono[i] = Math.max(-32768, Math.min(32767, Math.round(acc / channels)));
            }
        }

        if (this.inputSampleRate === TARGET_RATE) {
            return Buffer.from(mono.buffer, mono.byteOffset, mono.byteLength);
        }

        const ratio = this.inputSampleRate / TARGET_RATE;
        const outLen = Math.max(1, Math.floor(mono.length / ratio));
        const out = new Int16Array(outLen);
        for (let i = 0; i < outLen; i++) {
            const src = i * ratio;
            const i0 = Math.floor(src);
            const i1 = Math.min(i0 + 1, mono.length - 1);
            const frac = src - i0;
            out[i] = Math.round(mono[i0] * (1 - frac) + mono[i1] * frac);
        }
        return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
    }
}

function commonPrefixLength(a: string, b: string): number {
    const len = Math.min(a.length, b.length);
    let i = 0;
    while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
    return i;
}

/** Raw-string offset just past the `n`-th CONTENT character, where a content
 *  character is a letter or a digit (Han included) — whitespace and punctuation
 *  are skipped, because the model re-punctuates as it revises. */
function rawIndexAfterNthContentChar(raw: string, n: number): number {
    if (n <= 0) return 0;
    let seen = 0;
    for (let i = 0; i < raw.length; i += 1) {
        if (!CONTENT_CHAR.test(raw[i])) continue;
        seen += 1;
        if (seen === n) return i + 1;
    }
    return raw.length;
}

const CONTENT_CHAR = /[\p{L}\p{N}]/u;

/**
 * Alignment key: letters and digits only.
 *
 * Both whitespace AND punctuation have to go. The model re-spaces Chinese and
 * swaps ，for , (and vice versa) as it revises a sentence, so an alignment that
 * counted punctuation saw a "rewrite" on every one of those edits, fell back to
 * the last common character, and re-emitted the tail of the sentence
 * ("...把查询延迟从 200，把查询延迟从 200 毫秒降到了"). Content characters are
 * stable; their formatting is not.
 */
function contentKey(text: string): string {
    let out = '';
    for (const ch of text) {
        if (CONTENT_CHAR.test(ch)) out += ch;
    }
    return out;
}

/**
 * The transcription model spaces Chinese the way it spaces English, so a
 * sentence arrives as "我负责过一个基于 哈希表的 缓存系统". Chinese has no
 * word spaces; leaving them in makes the transcript look broken and costs the
 * answering model tokens it has to see through. Only spaces BETWEEN two
 * CJK/fullwidth characters are dropped — "从 200 毫秒" keeps its digits
 * readable, and pure-English text is untouched.
 */
function tidyCjkSpacing(text: string): string {
    const cjk = '\\u3000-\\u303f\\u4e00-\\u9fff\\uff00-\\uffef';
    const re = new RegExp(`([${cjk}])[ \\t]+(?=[${cjk}])`, 'g');
    let out = text;
    // Two passes: "A B C" needs the first match to expose the next one.
    for (let i = 0; i < 3; i += 1) {
        const next = out.replace(re, '$1');
        if (next === out) break;
        out = next;
    }
    return out;
}

export default GeminiLiveSTT;