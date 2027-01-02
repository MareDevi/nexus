import type { MediaFocusOwner } from "./types";

export interface MediaFocusCallbacks {
  pauseMusic(): Promise<boolean> | boolean;
  pauseVideo?: () => Promise<void> | void;
  onFocusChanged(owner: MediaFocusOwner): void;
}

export interface AcquireVideoFocusResult {
  owner: MediaFocusOwner;
  pausedMusic: boolean;
  pauseFailed: boolean;
}

export interface ReleaseVideoFocusResult {
  owner: MediaFocusOwner;
  autoResumed: boolean;
  wasMusicSuspended: boolean;
}

/**
 * Exclusive audio-focus arbiter between music and video playback.
 *
 * Video taking focus pauses music and remembers that it was suspended, but releasing video
 * focus never resumes music automatically: the user always resumes playing explicitly.
 */
export class MediaFocusCoordinator {
  private owner: MediaFocusOwner = "none";
  private musicSessionAlive = false;
  private musicSuspended = false;
  private readonly callbacks: MediaFocusCallbacks;

  constructor(callbacks: MediaFocusCallbacks) {
    this.callbacks = callbacks;
  }

  getOwner(): MediaFocusOwner {
    return this.owner;
  }

  hasAliveMusicSession(): boolean {
    return this.musicSessionAlive;
  }

  isMusicSuspended(): boolean {
    return this.musicSuspended;
  }

  requestMusicFocus(): Promise<void> | void {
    const finalize = () => {
      this.musicSessionAlive = true;
      this.musicSuspended = false;
      this.owner = "music";
      this.callbacks.onFocusChanged("music");
    };
    if (this.owner === "video" && this.callbacks.pauseVideo) {
      let paused: Promise<void> | void;
      try {
        paused = this.callbacks.pauseVideo();
      } catch {
        finalize();
        return;
      }
      if (paused && typeof (paused as Promise<void>).then === "function") {
        return Promise.resolve(paused)
          .catch(() => {})
          .then(() => {
            finalize();
          });
      }
    }
    finalize();
  }

  async acquireVideoFocus(): Promise<AcquireVideoFocusResult> {
    if (this.owner === "video") {
      return { owner: "video", pausedMusic: false, pauseFailed: false };
    }

    let pausedMusic = false;
    if (this.owner === "music") {
      let paused = false;
      try {
        paused = (await this.callbacks.pauseMusic()) === true;
      } catch {
        paused = false;
      }
      if (!paused) {
        // Do not commit focus or mark music suspended when pause was not confirmed.
        return { owner: this.owner, pausedMusic: false, pauseFailed: true };
      }
      this.musicSuspended = true;
      pausedMusic = true;
    }

    this.owner = "video";
    this.callbacks.onFocusChanged("video");
    return { owner: "video", pausedMusic, pauseFailed: false };
  }

  notifyMusicPauseFailed(): void {
    this.musicSuspended = false;
  }

  releaseVideoFocus(): ReleaseVideoFocusResult {
    if (this.owner !== "video") {
      return {
        owner: this.owner,
        autoResumed: false,
        wasMusicSuspended: this.musicSuspended,
      };
    }

    const wasMusicSuspended = this.musicSuspended;
    const nextOwner: MediaFocusOwner = this.musicSessionAlive ? "music" : "none";
    this.owner = nextOwner;
    this.musicSuspended = false;
    this.callbacks.onFocusChanged(nextOwner);
    return { owner: nextOwner, autoResumed: false, wasMusicSuspended };
  }

  releaseMusicFocus(): void {
    this.musicSessionAlive = false;
    if (this.owner === "music") {
      this.musicSuspended = false;
      this.owner = "none";
      this.callbacks.onFocusChanged("none");
    }
  }
}
