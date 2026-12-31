// Stream only with standard MediaSource support for raw MP3. Don't rely
// on an iPhone keeping a ManagedMediaSource producer alive in the background.
export class Mp3Stream {
  #source = new MediaSource();
  #buffer;
  #queue = [];
  #finished = false;
  #closed = false;

  static supported() {
    return globalThis.MediaSource?.isTypeSupported?.("audio/mpeg") === true;
  }

  constructor(ready, failed) {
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
      } catch (error) {
        failed(error);
      }
    };
  }

  append(bytes) {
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
      if (this.#queue.length) this.#buffer.appendBuffer(this.#queue.shift());
      else if (this.#finished && this.#source.readyState === "open") this.#source.endOfStream();
    } catch (error) {
      this.failed(error);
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
export function mediaControls(player, { title, author }) {
  const audioSession = navigator.audioSession;
  const previous = audioSession?.type;
  try {
    if (audioSession) audioSession.type = "playback";
  } catch {
    /* The platform owns the audio session. */
  }

  const session = navigator.mediaSession;
  const actions = {
    play: () => player.play(),
    pause: () => player.pause(),
    seekbackward: ({ seekOffset } = {}) => player.seekTime(player.time - (seekOffset ?? 15)),
    seekforward: ({ seekOffset } = {}) => player.seekTime(player.time + (seekOffset ?? 15)),
    seekto: ({ seekTime }) => player.seekTime(seekTime),
  };
  function setActions(install) {
    for (const [action, handler] of Object.entries(actions)) {
      try {
        session.setActionHandler(action, install ? handler : null);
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
      if (player.duration > 0) {
        session.setPositionState?.({
          duration: player.duration,
          playbackRate: player.rate,
          position: Math.min(player.time, player.duration),
        });
      }
    },
    close() {
      if (session) {
        setActions(false);
        session.metadata = null;
        session.playbackState = "none";
        session.setPositionState?.();
      }
      try {
        if (audioSession) audioSession.type = previous;
      } catch {
        /* The platform owns the audio session. */
      }
    },
  };
}
