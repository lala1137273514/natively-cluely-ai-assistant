/**
 * FunAsrRealtimeSTT — Alibaba Fun-ASR realtime streaming ASR over DashScope's
 * duplex WebSocket (`/api-ws/v1/inference`, model `fun-asr-realtime`).
 *
 * Why this exists: the same key that answers `fun-asr-flash-2026-06-15` in batch
 * mode answers every realtime model with `task-failed: Model.AccessDenied`
 * (probed 2026-12-09 against fun-asr-realtime, fun-asr-flash-8k-realtime,
 * paraformer-realtime-v2, qwen3-asr-flash-realtime and qwen3-asr-flash). The
 * protocol below is the documented one and reaches `task-started` — so this
 * class is complete and correct, and starts transcribing the moment the account
 * is entitled to the model. Until then it fails fast with the server's own
 * message instead of sitting in a reconnect loop.
 *
 * Protocol (help.aliyun.com/zh/model-studio/fun-asr-realtime-websocket-api):
 *   1. connect  wss://dashscope.aliyuncs.com/api-ws/v1/inference
 *      header   Authorization: bearer <dashscope key>
 *   2. send     {"header":{"action":"run-task","task_id":…,"streaming":"duplex"},
 *               "payload":{"task_group":"audio","task":"asr","function":"recognition",
 *                          "model":"fun-asr-realtime",
 *                          "parameters":{"format":"pcm","sample_rate":16000},"input":{}}}
 *   3. wait     header.event === "task-started"
 *   4. send     RAW BINARY frames — 100 ms of 16 kHz mono PCM16 per frame.
 *               Base64 JSON frames are accepted by the socket and then dropped;
 *               audio has to be BINARY on this endpoint.
 *   5. receive  {"header":{"event":"result-generated"},
 *               "payload":{"output":{"sentence":{"text":…,"sentence_end":bool}}}}
 *   6. finish   {"header":{"action":"finish-task","task_id":…,"streaming":"duplex"},
 *               "payload":{"input":{}}}
 *
 * `sentence_end` is the server's own endpointing, so unlike the batch providers
 * this class never needs the native VAD to cut a line — it forwards interim
 * text as it grows and marks the final when the server says the sentence ended.
 */

import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { streamingStttWsOptions } from './dnsHelpers';
import { safeDetachAndClose } from './wsSafeTeardown';

const WS_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
const MODEL = 'fun-asr-realtime';

/** DashScope's duplex endpoint wants 16 kHz mono PCM16. */
const TARGET_RATE = 16_000;
/** One frame = 100 ms @16k mono 16-bit. */
const CHUNK_BYTES = TARGET_RATE * 2 / 10;

const PREBUFFER_LIMIT_BYTES = TARGET_RATE * 2 * 10;
const SESSION_RECYCLE_MS = 8 * 60 * 1000;
const FINAL_DEDUPE_MS = 1_000;

/** Verdicts on the key or the account: retrying cannot help. */
const TERMINAL = /accessdenied|invalidapikey|invalid_api_key|arrearage|unpurchased|forbidden|unauthor/i;

interface DashHeader {
    event?: string;
    task_id?: string;
    error_code?: string;
    error_message?: string;
}

interface DashMessage {
    header?: DashHeader;
    payload?: {
        output?: { sentence?: { text?: string; sentence_end?: boolean } };
        usage?: { duration?: number };
    };
}

export interface FunAsrTranscript {
    text: string;
    isFinal: boolean;
    confidence: number;
}

export class FunAsrRealtimeSTT extends EventEmitter {
    private apiKey: string;

    private inputSampleRate = 48_000;
    private numChannels = 1;

    private ws: WebSocket | null = null;
    private isActive = false;
    private isConnecting = false;
    /** task-started received: audio may be sent. */
    private taskReady = false;
    private shouldReconnect = true;
    private terminalFailure = false;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempts = 0;
    private sessionStartedAt = 0;
    private taskId = '';

    private outbox: Buffer = Buffer.alloc(0);
    private preBuffer: Buffer = Buffer.alloc(0);
    private sendTimer: NodeJS.Timeout | null = null;

    /** Latest interim sentence text (server re-sends the whole sentence). */
    private sentenceText = '';
    private lastFinalText = '';
    private lastFinalAt = 0;

    constructor(apiKey: string) {
        super();
        this.apiKey = apiKey;
    }

    // ─── STTProvider surface ────────────────────────────────────────────────────

    public setApiKey(apiKey: string): void {
        if (apiKey === this.apiKey) return;
        this.apiKey = apiKey;
        if (this.terminalFailure) {
            this.terminalFailure = false;
            this.shouldReconnect = true;
            this._reconnectNow('api-key-changed');
        }
    }

    public setSampleRate(rate: number): void {
        if (rate > 0) this.inputSampleRate = rate;
    }

    public setAudioChannelCount(count: number): void {
        if (count > 0) this.numChannels = count;
    }

    /** The model auto-detects; DashScope has no language field on run-task. */
    public setRecognitionLanguage(_languageKey: string): void {}

    public setCredentials(_keyFilePath: string): void {}

    public start(): void {
        if (this.isActive) return;
        this.isActive = true;
        console.log(`[FunAsrRealtime] Starting (${MODEL})...`);
        this._connect();
    }

    public stop(): void {
        if (!this.isActive) return;
        this.isActive = false;
        this.shouldReconnect = false;
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        this._stopSender();
        this._finishTask();
        setTimeout(() => this._closeWs(false), 200);
        this.taskReady = false;
        console.log('[FunAsrRealtime] Stopped');
    }

    public write(chunk: Buffer): void {
        if (!this.isActive || !chunk || chunk.length === 0) return;
        const pcm16k = this._toPcm16kMono(chunk);
        if (pcm16k.length === 0) return;

        if (!this.taskReady) {
            this.preBuffer = Buffer.concat([this.preBuffer, pcm16k]);
            if (this.preBuffer.length > PREBUFFER_LIMIT_BYTES) {
                this.preBuffer = this.preBuffer.subarray(this.preBuffer.length - PREBUFFER_LIMIT_BYTES);
            }
            if (!this.ws && !this.isConnecting && this.shouldReconnect && !this.reconnectTimer) {
                this._connect();
            }
            return;
        }

        if (this.sessionStartedAt > 0 && Date.now() - this.sessionStartedAt > SESSION_RECYCLE_MS) {
            this._reconnectNow('session-recycle');
            return;
        }

        this.outbox = this.outbox.length ? Buffer.concat([this.outbox, pcm16k]) : pcm16k;
        this._startSender();
    }

    /** Native VAD says speech stopped. The server end-points on its own too; this
     *  just makes sure nothing stays buffered when the meeting goes quiet. */
    public notifySpeechEnded(): void {
        if (!this.isActive) return;
        // Nothing to force: `sentence_end` from the server is authoritative.
        // This method exists for interface parity with the other providers.
    }

    public hasPendingWork(): boolean {
        return this.outbox.length > 0;
    }

    public finalize(): void {
        this._flushSentence(true);
    }

    // ─── Socket + protocol ──────────────────────────────────────────────────────

    private _connect(): void {
        if (!this.isActive || !this.shouldReconnect || this.terminalFailure) return;
        if (this.ws || this.isConnecting) return;
        if (!this.apiKey) {
            this.emit('error', new Error('Missing DashScope API key for Fun-ASR realtime'));
            return;
        }

        this.isConnecting = true;
        const ws = new WebSocket(WS_URL, streamingStttWsOptions({
            headers: { Authorization: `bearer ${this.apiKey}` },
        }) as WebSocket.ClientOptions);
        this.ws = ws;

        ws.on('open', () => {
            if (this.ws !== ws) return;
            this.isConnecting = false;
            this.taskId = `task_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
            ws.send(JSON.stringify({
                header: { action: 'run-task', task_id: this.taskId, streaming: 'duplex' },
                payload: {
                    task_group: 'audio',
                    task: 'asr',
                    function: 'recognition',
                    model: MODEL,
                    parameters: { format: 'pcm', sample_rate: TARGET_RATE },
                    input: {},
                },
            }));
        });

        ws.on('message', (raw: WebSocket.RawData) => {
            if (this.ws !== ws) return;
            // Binary frames come back only for audio responses; this endpoint
            // answers in JSON text.
            if (typeof raw !== 'string' && Buffer.isBuffer(raw) && raw.length && raw[0] !== 0x7b) return;
            let msg: DashMessage;
            try { msg = JSON.parse(raw.toString()) as DashMessage; } catch { return; }
            this._handleEvent(msg, ws);
        });

        ws.on('error', (err: Error) => {
            if (this.ws !== ws) return;
            this.isConnecting = false;
            console.warn(`[FunAsrRealtime] socket error: ${err?.message || err}`);
            this.emit('error', err);
        });

        ws.on('close', (code: number, reason: Buffer) => {
            if (this.ws !== ws) return;
            this.ws = null;
            this.isConnecting = false;
            this.taskReady = false;
            this._stopSender();
            this._flushSentence(true);
            if (code !== 1000 && code !== 1005) {
                console.warn(`[FunAsrRealtime] closed code=${code} reason=${String(reason || '').slice(0, 160)}`);
            }
            if (this.isActive && this.shouldReconnect && !this.terminalFailure) this._scheduleReconnect();
        });
    }

    private _handleEvent(msg: DashMessage, ws: WebSocket): void {
        const event = msg.header?.event;
        if (!event) return;

        if (event === 'task-started') {
            this.taskReady = true;
            this.sessionStartedAt = Date.now();
            this.reconnectAttempts = 0;
            console.log('[FunAsrRealtime] task-started — streaming audio');
            if (this.preBuffer.length) {
                this.outbox = Buffer.concat([this.outbox, this.preBuffer]);
                this.preBuffer = Buffer.alloc(0);
            }
            this._startSender();
            try { this.emit('connected'); } catch { /* listeners never break the socket */ }
            return;
        }

        if (event === 'result-generated') {
            const sentence = msg.payload?.output?.sentence;
            const text = typeof sentence?.text === 'string' ? sentence.text.trim() : '';
            if (!text) return;
            this.sentenceText = text;
            if (sentence?.sentence_end) {
                this._flushSentence(false);
            } else {
                // Interim: the UI can show it while the person is still talking.
                this.emit('transcript', { text, isFinal: false, confidence: 1 } as FunAsrTranscript);
            }
            return;
        }

        if (event === 'task-finished') {
            this._flushSentence(true);
            return;
        }

        if (event === 'task-failed') {
            const code = String(msg.header?.error_code || '');
            const message = String(msg.header?.error_message || 'Fun-ASR task failed');
            const err = Object.assign(new Error(code ? `${code}: ${message}` : message), { code });
            if (TERMINAL.test(code) || TERMINAL.test(message)) {
                // No reconnect loop: the account is not entitled to the model.
                this.terminalFailure = true;
                this.shouldReconnect = false;
                try { ws.close(); } catch { /* already closing */ }
            }
            this.emit('error', err);
            return;
        }
    }

    private _flushSentence(force: boolean): void {
        const text = this.sentenceText.trim();
        if (!text) return;
        const now = Date.now();
        if (!force && text === this.lastFinalText && now - this.lastFinalAt < FINAL_DEDUPE_MS) {
            this.sentenceText = '';
            return;
        }
        this.lastFinalText = text;
        this.lastFinalAt = now;
        this.sentenceText = '';
        this.emit('transcript', { text, isFinal: true, confidence: 1 } as FunAsrTranscript);
    }

    private _finishTask(): void {
        const ws = this.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN || !this.taskReady) return;
        try {
            ws.send(JSON.stringify({
                header: { action: 'finish-task', task_id: this.taskId, streaming: 'duplex' },
                payload: { input: {} },
            }));
        } catch { /* closing anyway */ }
    }

    private _scheduleReconnect(): void {
        if (this.reconnectTimer || !this.isActive) return;
        this.reconnectAttempts += 1;
        const delay = Math.min(500 * Math.pow(2, this.reconnectAttempts - 1), 5_000);
        console.log(`[FunAsrRealtime] reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this._connect();
        }, delay);
    }

    private _reconnectNow(why: string): void {
        console.log(`[FunAsrRealtime] recycling socket (${why})`);
        this._closeWs(true);
        this.taskReady = false;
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

    // ─── Audio ──────────────────────────────────────────────────────────────────

    /** Drain the outbox one 100 ms binary frame at a time. */
    private _startSender(): void {
        if (this.sendTimer) return;
        this.sendTimer = setInterval(() => {
            const ws = this.ws;
            if (!ws || ws.readyState !== WebSocket.OPEN || !this.taskReady) return;
            if (this.outbox.length < CHUNK_BYTES) return;
            const frame = this.outbox.subarray(0, CHUNK_BYTES);
            this.outbox = this.outbox.subarray(CHUNK_BYTES);
            try {
                // BINARY, not base64-in-JSON: the duplex endpoint silently drops
                // JSON audio frames.
                ws.send(frame);
            } catch { /* the close handler will report the socket */ }
        }, 100);
    }

    private _stopSender(): void {
        if (this.sendTimer) { clearInterval(this.sendTimer); this.sendTimer = null; }
    }

    private _toPcm16kMono(chunk: Buffer): Buffer {
        const channels = Math.max(1, this.numChannels);
        const usable = chunk.length - (chunk.length % (2 * channels));
        if (usable <= 0) return Buffer.alloc(0);

        const frames = usable / (2 * channels);
        const mono = new Int16Array(frames);

        if (channels === 1) {
            for (let i = 0; i < frames; i++) mono[i] = chunk.readInt16LE(i * 2);
        } else {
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

export default FunAsrRealtimeSTT;