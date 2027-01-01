import type { Player } from "./player.ts";
import type { Metadata } from "./types.ts";

// Stream only with standard MediaSource support for raw MP3. Don't rely
// on an iPhone keeping a ManagedMediaSource producer alive in the background.
export class Mp3Stream {
  #source = new MediaSource();
  readonly url: string;
  readonly ready: () => void;
  readonly failed: () => void;
  #buffer?: SourceBuffer;
  #queue: ArrayBuffer[] = [];
  #finished = false;
  #closed = false;

  static supported() {
    return globalThis.MediaSource?.isTypeSupported?.("audio/mpeg") === true;
  }

  constructor(ready: () => void, failed: () => void) {
    this.ready = ready;
    this.failed = failed;
    this.url = URL.createObjectURL(this.#source);
    this.#source.onsourceopen = () => {
      if (this.#closed || this.#buffer) return;
      try {
        this.#buffer = this.#source.addSourceBuffer("audio/mpeg");
        this.#buffer.onupdateend = () => {
          if (this.#closed) return;
          this.ready();
          this.#pump();
        };
        this.#buffer.onerror = failed;
        this.#pump();
      } catch {
        failed();
      }
    };
  }

  append(bytes: ArrayBuffer) {
    this.#queue.push(bytes);
    this.#pump();
  }

  finish() {
    this.#finished = true;
    this.#pump();
  }

  #pump() {
    if (this.#closed || !this.#buffer || this.#buffer.updating) return;
    try {
      if (this.#queue.length) this.#buffer.appendBuffer(this.#queue.shift()!);
      else if (this.#finished && this.#source.readyState === "open") this.#source.endOfStream();
    } catch {
      this.failed();
    }
  }

  close() {
    this.#closed = true;
    this.#queue.length = 0;
    this.#source.onsourceopen = null;
    if (this.#buffer) this.#buffer.onupdateend = this.#buffer.onerror = null;
    URL.revokeObjectURL(this.url);
  }
}

// Support varies by browser and action; missing system controls must never
// prevent an article from playing through the in-page controls.
export function mediaControls(player: Player, { title, author }: Metadata) {
  const audioSession = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  const previous = audioSession?.type;
  try {
    if (audioSession) audioSession.type = "playback";
  } catch {
    /* The platform owns the audio session. */
  }

  const session = navigator.mediaSession;
  const actions: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = {
    play: () => player.play(),
    pause: () => player.pause(),
    seekbackward: ({ seekOffset }) => player.seekTime(player.time - (seekOffset ?? 15)),
    seekforward: ({ seekOffset }) => player.seekTime(player.time + (seekOffset ?? 15)),
  };
  // Let the OS scrub the native media element. A JS seekto handler and a
  // separate position clock can race Safari's seek while the tab is suspended.
  // Only the unfinished MediaSource has no finite duration of its own.
  let reportingStream = false;
  function clearStreamPosition() {
    if (!reportingStream) return;
    session.setPositionState?.();
    reportingStream = false;
  }

  function setActions(install: boolean) {
    for (const [action, handler] of Object.entries(actions)) {
      try {
        session.setActionHandler(action as MediaSessionAction, install ? handler : null);
      } catch {
        /* Unsupported action. */
      }
    }
  }
  if (session) {
    if (globalThis.MediaMetadata) {
      session.metadata = new MediaMetadata({
        title: title || "Read aloud",
        artist: author || "read.samwho.dev",
        artwork: [192, 512].map((size) => ({
          src: new URL(`./icon-${size}.png`, location.href).href,
          sizes: `${size}x${size}`,
          type: "image/png",
        })),
      });
    }
    setActions(true);
  }
  return {
    update() {
      if (!session) return;
      session.playbackState = player.audio.paused ? "paused" : "playing";
      const { audio } = player;
      if (audio.duration !== Infinity) return clearStreamPosition();
      if (audio.seeking || !audio.buffered.length) return;
      const duration = audio.buffered.end(audio.buffered.length - 1);
      if (duration > 0 && Number.isFinite(duration)) {
        session.setPositionState?.({
          duration,
          playbackRate: audio.playbackRate,
          position: Math.min(audio.currentTime, duration),
        });
        reportingStream = true;
      }
    },
    close() {
      if (session) {
        setActions(false);
        session.metadata = null;
        session.playbackState = "none";
        clearStreamPosition();
      }
      try {
        if (audioSession && previous) audioSession.type = previous;
      } catch {
        /* The platform owns the audio session. */
      }
    },
  };
}
