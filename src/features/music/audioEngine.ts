import { MpvAudio } from "nexus-mpv";
import type { AudioEngine, AudioEngineLoadArgs, AudioEngineState } from "./types";

const AUDIO_STATUSES: readonly AudioEngineState["status"][] = [
  "idle",
  "loading",
  "playing",
  "paused",
  "error",
];

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function optionalPositiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function clampVolume(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(100, value))
    : fallback;
}

export function createDefaultAudioEngineState(): AudioEngineState {
  return {
    status: "idle",
    positionSeconds: 0,
    durationSeconds: 0,
    volume: 100,
    generationId: 0,
    eofGenerationId: null,
    error: null,
    sampleRate: null,
    channels: null,
    format: null,
    bitrate: null,
  };
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * Parses a `MpvAudio.load()` reply without ever throwing on malformed JSON.
 */
export function parseAudioEngineLoadReply(raw: unknown): { ok: boolean; error?: string } {
  const obj = parseJsonObject(raw);
  if (!obj) {
    return { ok: false, error: "Invalid response from audio engine" };
  }
  if (obj.ok === true) return { ok: true };
  if (obj.ok === false) {
    return {
      ok: false,
      error: typeof obj.error === "string" && obj.error.trim() ? obj.error : "Audio load failed",
    };
  }
  return { ok: false, error: "Invalid response from audio engine" };
}

/**
 * Parses an `MpvAudio.getState()` snapshot without ever throwing on malformed JSON.
 * Unknown or invalid fields fall back to safe defaults.
 */
export function parseAudioEngineState(raw: unknown): AudioEngineState {
  const obj = parseJsonObject(raw);
  if (!obj) return createDefaultAudioEngineState();

  const statusRaw = obj.status;
  const status = AUDIO_STATUSES.includes(statusRaw as AudioEngineState["status"])
    ? (statusRaw as AudioEngineState["status"])
    : "idle";
  const eofRaw = obj.eofGenerationId;
  const eofGenerationId =
    typeof eofRaw === "number" && Number.isFinite(eofRaw) ? eofRaw : null;
  const format = typeof obj.format === "string" && obj.format.trim() ? obj.format : null;
  const error = typeof obj.error === "string" && obj.error.trim() ? obj.error : null;

  return {
    status,
    positionSeconds: Math.max(0, finiteNumber(obj.positionSeconds, 0)),
    durationSeconds: Math.max(0, finiteNumber(obj.durationSeconds, 0)),
    volume: clampVolume(obj.volume, 100),
    generationId: Math.max(0, finiteNumber(obj.generationId, 0)),
    eofGenerationId,
    error,
    sampleRate: optionalPositiveNumber(obj.sampleRate),
    channels: optionalPositiveNumber(obj.channels),
    format,
    bitrate: optionalPositiveNumber(obj.bitrate),
  };
}

function serializeLoadArgs(args: AudioEngineLoadArgs): string {
  return JSON.stringify({
    url: args.url,
    headers: args.headers ?? {},
    generationId: args.generationId,
    startSeconds: args.startSeconds,
    replaygain: args.replaygain,
  });
}

export function createDefaultAudioEngine(): AudioEngine {
  return {
    async load(args) {
      try {
        const raw = MpvAudio.load(serializeLoadArgs(args));
        return parseAudioEngineLoadReply(raw);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error && err.message ? err.message : "Audio engine unavailable",
        };
      }
    },

    async play() {
      try {
        return MpvAudio.play() === true;
      } catch {
        return false;
      }
    },

    async pause() {
      try {
        return MpvAudio.pause() === true;
      } catch {
        return false;
      }
    },

    async seek(seconds) {
      if (!Number.isFinite(seconds)) return false;
      try {
        return MpvAudio.seek(Math.max(0, seconds)) === true;
      } catch {
        return false;
      }
    },

    async setVolume(volume) {
      if (!Number.isFinite(volume)) return false;
      try {
        return MpvAudio.setVolume(Math.max(0, Math.min(100, volume))) === true;
      } catch {
        return false;
      }
    },

    async stop() {
      try {
        return MpvAudio.stop() === true;
      } catch {
        return false;
      }
    },

    async getState() {
      try {
        return parseAudioEngineState(MpvAudio.getState());
      } catch (err) {
        return {
          ...createDefaultAudioEngineState(),
          status: "error",
          error: err instanceof Error && err.message ? err.message : "Audio engine unavailable",
        };
      }
    },
  };
}
