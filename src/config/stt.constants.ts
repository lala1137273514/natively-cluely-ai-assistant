/**
 * Speech-to-Text Provider Constants
 * Configuration for STT providers (Google gRPC, REST, WebSocket)
 */

export type SttProviderId = 'google' | 'groq' | 'openai' | 'deepgram' | 'elevenlabs' | 'azure' | 'ibmwatson' | 'natively' | 'gemini' | 'funasr' | 'funasr-rt';

export interface SttProviderConfig {
    id: SttProviderId;
    name: string;
    description: string;
    endpoint: string;
    model: string;
    /** Available models for this provider (for user selection) */
    availableModels?: { id: string; label: string }[];
    /** Upload type: 'multipart' for FormData, 'binary' for raw body, 'websocket' for streaming */
    uploadType?: 'multipart' | 'binary' | 'websocket';
    authHeader: (apiKey: string) => Record<string, string>;
    /** Path to extract transcript text from the JSON response */
    responseContentPath: string;
    /** Extra form fields to include in the multipart upload */
    extraFormFields?: Record<string, string>;
}

export const STT_PROVIDERS: Record<SttProviderId, SttProviderConfig> = {
    google: {
        id: 'google',
        name: 'Google Cloud (Default)',
        description: 'Uses gRPC streaming via Google Cloud Service Account',
        endpoint: '', // Google uses gRPC, not REST
        model: '',
        authHeader: () => ({}),
        responseContentPath: '',
    },
    groq: {
        id: 'groq',
        name: 'Groq Whisper (Fast)',
        description: 'Ultra-fast transcription via Groq API',
        endpoint: 'https://api.groq.com/openai/v1/audio/transcriptions',
        model: 'whisper-large-v3-turbo',
        uploadType: 'multipart',
        availableModels: [
            { id: 'whisper-large-v3-turbo', label: 'Whisper Large V3 Turbo (Fastest)' },
            { id: 'whisper-large-v3', label: 'Whisper Large V3 (Most Accurate)' },
        ],
        authHeader: (apiKey: string) => ({
            Authorization: `Bearer ${apiKey}`,
        }),
        responseContentPath: 'text',
        extraFormFields: {
            temperature: '0',
            response_format: 'json',
            language: 'en',
        },
    },
    openai: {
        id: 'openai',
        name: 'OpenAI Whisper',
        description: 'Transcription via OpenAI Whisper API',
        endpoint: 'https://api.openai.com/v1/audio/transcriptions',
        model: 'whisper-1',
        uploadType: 'multipart',
        authHeader: (apiKey: string) => ({
            Authorization: `Bearer ${apiKey}`,
        }),
        responseContentPath: 'text',
    },
    deepgram: {
        id: 'deepgram',
        name: 'Deepgram Nova-3',
        description: 'Real-time streaming transcription via Deepgram WebSocket',
        endpoint: 'wss://api.deepgram.com/v1/listen',
        model: 'nova-3',
        uploadType: 'websocket',
        authHeader: (apiKey: string) => ({
            Authorization: `Token ${apiKey}`,
        }),
        responseContentPath: 'channel.alternatives[0].transcript',
    },
    elevenlabs: {
        id: 'elevenlabs',
        name: 'ElevenLabs Scribe',
        description: 'Scribe v3 API',
        endpoint: 'https://api.elevenlabs.io/v1/speech-to-text',
        model: 'scribe_v3',
        uploadType: 'multipart',
        authHeader: (apiKey: string) => ({
            'xi-api-key': apiKey,
        }),
        responseContentPath: 'text',
    },
    azure: {
        id: 'azure',
        name: 'Azure Speech',
        description: 'Microsoft Azure Cognitive Services STT',
        endpoint: 'https://{region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1',
        model: '',
        uploadType: 'binary',
        authHeader: (apiKey: string) => ({
            'Ocp-Apim-Subscription-Key': apiKey,
        }),
        responseContentPath: 'DisplayText',
    },
    ibmwatson: {
        id: 'ibmwatson',
        name: 'IBM Watson',
        description: 'IBM Watson Speech-to-Text cloud service',
        endpoint: 'https://api.{region}.speech-to-text.watson.cloud.ibm.com/v1/recognize',
        model: '',
        uploadType: 'binary',
        authHeader: (apiKey: string) => ({
            Authorization: `Basic ${btoa(`apikey:${apiKey}`)}`,
        }),
        responseContentPath: 'results[0].alternatives[0].transcript',
    },
    natively: {
        id: 'natively',
        // Comes with a Natively API plan, not the Pro licence: a Pro licence
        // alone has no managed transcription.
        name: 'Natively API',
        description: 'Managed transcription with a Natively API plan',
        endpoint: '', 
        model: '',
        uploadType: 'websocket',
        authHeader: () => ({}),
        responseContentPath: '',
    },
    gemini: {
        id: 'gemini',
        // Same key as AI Providers. Not `google`: that id is Cloud Speech over
        // gRPC with a service-account JSON, and it rejects AI Studio keys.
        name: 'Gemini Transcribe',
        description: 'Real-time transcription via gemini-3.5-transcribe-live (Live API WebSocket) using your Gemini AI key',
        endpoint: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
        model: 'gemini-3.5-transcribe-live',
        uploadType: 'websocket',
        authHeader: (apiKey: string) => ({ 'x-goog-api-key': apiKey }),
        responseContentPath: 'serverContent.interimInputTranscription.text',
    },
    funasr: {
        id: 'funasr',
        // Alibaba Cloud FunASR. Batch, not streaming — the accuracy pick for
        // Mandarin (measured: 15.4 s of Chinese in 1268 ms, full-width
        // punctuation, no word spaces). Uses the same DashScope key as Qwen ASR.
        name: 'Alibaba FunASR',
        description: 'Batch transcription via fun-asr-flash (DashScope key), strongest on Mandarin',
        endpoint: 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
        model: 'fun-asr-flash-2026-06-15',
        uploadType: 'multipart',
        authHeader: (apiKey: string) => ({ Authorization: `Bearer ${apiKey}` }),
        responseContentPath: 'output.output.sentence.text',
    },
    'funasr-rt': {
        id: 'funasr-rt',
        // The STREAMING FunASR model (fun-asr-realtime), not the batch flash
        // model above. Duplex WebSocket, raw binary PCM frames, server-side
        // endpointing, ~0.3 s first word. Same DashScope key as the two rows
        // above. Requires the account to be entitled to fun-asr-realtime.
        name: 'Alibaba FunASR Realtime',
        description: 'Streaming ASR via fun-asr-realtime (duplex WebSocket, DashScope key)',
        endpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference',
        model: 'fun-asr-realtime',
        uploadType: 'websocket',
        authHeader: (apiKey: string) => ({ Authorization: `bearer ${apiKey}` }),
        responseContentPath: 'payload.output.sentence.text',
    },
};

export const STT_PROVIDER_OPTIONS = Object.values(STT_PROVIDERS);

export const DEFAULT_STT_PROVIDER: SttProviderId = 'google';

