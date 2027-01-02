export type RepeatMode = "off" | "all" | "one";

export interface MusicQueueItem {
  queueEntryId: string;
  sourceId: string;
  userId?: string;
  itemId: string;
  name: string;
  artists: string[];
  albumId?: string;
  albumName?: string;
  durationSeconds: number;
  discNumber?: number;
  trackNumber?: number;
  imageTag?: string;
  albumPrimaryImageTag?: string;
  qualityLabel?: string;
}

export interface AudioEngineState {
  status: "idle" | "loading" | "playing" | "paused" | "error";
  positionSeconds: number;
  durationSeconds: number;
  volume: number;
  generationId: number;
  eofGenerationId: number | null;
  error: string | null;
  sampleRate?: number | null;
  channels?: number | null;
  format?: string | null;
  bitrate?: number | null;
}

export interface AudioEngineLoadArgs {
  url: string;
  headers?: Record<string, string>;
  generationId: number;
  startSeconds?: number;
  replaygain?: string;
}

export interface AudioEngine {
  load(args: AudioEngineLoadArgs): Promise<{ ok: boolean; error?: string }>;
  play(): Promise<boolean>;
  pause(): Promise<boolean>;
  seek(seconds: number): Promise<boolean>;
  setVolume(volume: number): Promise<boolean>;
  stop(): Promise<boolean>;
  getState(): Promise<AudioEngineState>;
}

export type MediaFocusOwner = "none" | "music" | "video";
