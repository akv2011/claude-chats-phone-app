// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- a plain Promise around one WebSocket; SpeechService wraps it in Effect.tryPromise
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

/**
 * Transcription by the speech service behind Claude Code's hold-to-talk, on this machine's Claude
 * login (no API key, no local model), for the "chats" phone app (Arun, 2026-11-19: "voice should use
 * the claude one"). On when T3CODE_CLAUDE_VOICE=1. The service is not a published API: its address,
 * parameters and messages are the ones Claude Code 2.1.x uses, and a Claude Code update may change them.
 */
export const claudeVoiceEnabled = (): boolean => process.env.T3CODE_CLAUDE_VOICE === "1";

const SERVICE = "wss://api.anthropic.com/api/ws/speech_to_text/voice_stream";
const KEEP_ALIVE = '{"type":"KeepAlive"}';
const CHUNK_BYTES = 3_200; // 100 ms of 16 kHz 16-bit mono
const TIMEOUT_MS = 60_000;
// The service sends its last text and an endpoint about 1.5 s after the audio, then holds the
// socket open about 5 s more before closing (measured 11-20); answer once the text settles.
const SETTLE_MS = 400;
// An idle socket kept with KeepAlive answered as fast after 45 s as a fresh one (11-20).
const WARM_MS = 60_000;

/** Claude Code's login: a file on Linux, the login Keychain on macOS (the Mac standby). */
async function credentials(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (process.platform !== "darwin") throw error;
    const { stdout } = await promisify(execFile)("security", [
      "find-generic-password",
      "-s",
      "Claude Code-credentials",
      "-w",
    ]);
    return stdout;
  }
}

async function accessToken(): Promise<string> {
  const file = path.join(os.homedir(), ".claude", ".credentials.json");
  const raw = JSON.parse(await credentials(file).catch(() => "{}")) as {
    readonly claudeAiOauth?: { readonly accessToken?: unknown };
  };
  const token = raw.claudeAiOauth?.accessToken;
  if (typeof token !== "string" || token.length === 0) {
    throw new Error(`No Claude login on this machine (${file}).`);
  }
  return token;
}

/** 16 kHz mono samples in [-1, 1] to little-endian 16-bit PCM. */
function toLinear16(pcm: Float32Array): Uint8Array {
  const out = new DataView(new ArrayBuffer(pcm.length * 2));
  for (let i = 0; i < pcm.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, pcm[i] ?? 0));
    out.setInt16(i * 2, Math.round(sample * 32_767), true);
  }
  return new Uint8Array(out.buffer);
}

const serviceLanguage = (language: string) =>
  language === "auto" || language.length === 0 ? "en" : language;

/** The service's socket, once open (about 1.4 s from the Dell). */
async function openSocket(language: string): Promise<WebSocket> {
  const token = await accessToken();
  const query = new URLSearchParams({
    encoding: "linear16",
    sample_rate: "16000",
    channels: "1",
    endpointing_ms: "300",
    utterance_end_ms: "1000",
    language,
    use_conversation_engine: "true",
  });
  return await new Promise<WebSocket>((resolve, reject) => {
    // Node's WebSocket (undici) takes headers in its second argument.
    const socket = new WebSocket(`${SERVICE}?${query}`, {
      headers: { Authorization: `Bearer ${token}`, "x-app": "cli" },
    } as unknown as string[]);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      socket.send(KEEP_ALIVE);
      resolve(socket);
    };
    socket.onerror = () => reject(new Error("Could not reach Claude's speech service."));
  });
}

interface WarmSocket {
  readonly language: string;
  readonly socket: Promise<WebSocket>;
  readonly stop: () => void;
}
let warm: WarmSocket | null = null;

function takeWarm(language: string): Promise<WebSocket> | null {
  if (!warm || warm.language !== language) return null;
  const taken = warm;
  warm = null;
  taken.stop();
  return taken.socket;
}

/**
 * Opens a socket ahead of a recording. The phone asks for the voice status when the mic is
 * pressed, before it records, so the recording that follows skips the connect time.
 */
export function warmClaudeVoice(language = "auto"): void {
  if (warm) return;
  const lang = serviceLanguage(language);
  const socket = openSocket(lang);
  const keepAlive = setInterval(() => {
    socket.then(
      (s) => s.readyState === WebSocket.OPEN && s.send(KEEP_ALIVE),
      () => undefined,
    );
  }, 5_000);
  const expiry = setTimeout(() => {
    if (warm !== entry) return;
    warm = null;
    entry.stop();
    socket.then(
      (s) => s.close(),
      () => undefined,
    );
  }, WARM_MS);
  const entry: WarmSocket = {
    language: lang,
    socket,
    stop: () => {
      clearInterval(keepAlive);
      clearTimeout(expiry);
    },
  };
  warm = entry;
  socket.catch(() => {
    if (warm === entry) {
      warm = null;
      entry.stop();
    }
  });
}

async function takeSocket(language: string): Promise<WebSocket> {
  const socket = await takeWarm(language)?.catch(() => null);
  return socket?.readyState === WebSocket.OPEN ? socket : await openSocket(language);
}

export async function transcribeWithClaude(
  pcm: Float32Array,
  language: string,
  signal: AbortSignal,
): Promise<string> {
  const audio = toLinear16(pcm);
  const socket = await takeSocket(serviceLanguage(language));
  return await new Promise<string>((resolve, reject) => {
    const finals: string[] = [];
    let pending = "";
    let failure: Error | null = null;
    let done = false;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(settle);
      signal.removeEventListener("abort", abort);
      if (pending) finals.push(pending);
      if (failure && finals.length === 0) reject(failure);
      else resolve(finals.join(" ").trim());
      if (socket.readyState === WebSocket.OPEN) socket.close();
    };
    const abort = () => {
      failure = new Error("Transcription cancelled.");
      finish();
    };
    const timer = setTimeout(() => {
      failure = new Error("Claude's speech service did not answer within 60 s.");
      finish();
    }, TIMEOUT_MS);
    signal.addEventListener("abort", abort, { once: true });
    socket.onmessage = (event) => {
      const text =
        typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
      let message: { type?: string; data?: string; description?: string; message?: string };
      try {
        message = JSON.parse(text) as typeof message;
      } catch {
        return;
      }
      if (message.type === "TranscriptText" || message.type === "TranscriptInterim") {
        clearTimeout(settle);
        pending = message.data ?? pending;
      } else if (message.type === "TranscriptEndpoint") {
        if (pending) finals.push(pending);
        pending = "";
        clearTimeout(settle);
        settle = setTimeout(finish, SETTLE_MS);
      } else if (message.type === "TranscriptError" || message.type === "error") {
        failure = new Error(
          `Claude's speech service: ${message.description ?? message.message ?? "transcription failed"}`,
        );
      }
    };
    socket.onerror = () => {
      failure ??= new Error("Lost the connection to Claude's speech service.");
    };
    socket.onclose = finish;
    for (let at = 0; at < audio.length; at += CHUNK_BYTES) {
      socket.send(audio.subarray(at, at + CHUNK_BYTES));
    }
    socket.send('{"type":"CloseStream"}');
  });
}
