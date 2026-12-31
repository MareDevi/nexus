import { nativeComponent } from "nsh";

export interface MpvStateEvent {
  diagnosticId: number;
  loadGeneration?: number;
  position: number;
  duration: number;
  paused: boolean;
  playing?: boolean;
  internalHold?: boolean;
  renderGeneration?: number;
  videoPhase?: "waitingForFrame" | "switchingShaders" | "ready";
  eof: boolean;
  buffering: boolean;
  bufferPercent: number;
  cacheDuration: number;
  volume: number;
  muted: boolean;
  speed: number;
}

export interface MpvTrackItem {
  id: number;
  type: "audio" | "sub";
  title?: string | null;
  lang?: string | null;
  codec?: string | null;
  selected: boolean;
  external: boolean;
}

export interface MpvTracksEvent {
  diagnosticId?: number;
  loadGeneration?: number;
  tracks: MpvTrackItem[];
}

export interface MpvStatsEvent {
  rifeRequestId?: number;
  rifeApplied?: boolean;
  sourceFps?: number;
  outputFps?: number | null;
  diagnosticId?: number;
  loadGeneration?: number;
  videoCodec: string;
  width: number;
  height: number;
  fps: number;
  hwdec: string;
  droppedFrames: number;
  audioCodec: string;
  cacheBytes: number;
}

export interface MpvOutputEvent {
  diagnosticId: number;
  loadGeneration?: number;
  sourceTrc: string;
  dolbyVision: boolean;
  profile: string | null;
  mappingConfigured: boolean;
  backend: string;
  hdr: boolean;
  peakNits: number | null;
  bitDepth: number;
}

export interface MpvReadyEvent {
  apiVersion: string;
  backend?: string;
  configDir?: string;
  hasInputConf?: boolean;
  vo?: string;
  osdLevel?: string;
  glslShaders?: string;
}

export interface MpvDebugEvent {
  kind: string;
  key?: string;
  ok?: boolean;
  error?: string | null;
  glslShaders?: string;
}

export interface MpvErrorEvent {
  diagnosticId?: number;
  loadGeneration?: number;
  code: string;
  detail?: string;
}

export interface MpvSurfaceProps {
  hwdec?: string;
  cacheMaxMb?: number;
  subFontsDir?: string;
  mpvConfigDir?: string;
  initialShaders?: string[];
}

export interface MpvSurfaceEvents {
  ready: MpvReadyEvent;
  state: MpvStateEvent;
  tracks: MpvTracksEvent;
  stats: MpvStatsEvent;
  output: MpvOutputEvent;
  error: MpvErrorEvent;
  debug: MpvDebugEvent;
}

/**
 * Native libmpv surface on Linux (Wayland or GTK) and Windows (D3D11).
 * Registered by `ext/nexus-mpv` under `"nexus/mpv-surface"`.
 */
export const MpvSurface = nativeComponent<MpvSurfaceProps, MpvSurfaceEvents>(
  "nexus/mpv-surface",
  {
    props: ["hwdec", "cacheMaxMb", "subFontsDir", "mpvConfigDir", "initialShaders"],
    events: ["ready", "state", "tracks", "stats", "output", "error", "debug"],
  },
);
