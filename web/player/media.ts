import type { Metadata } from "../types.ts";

interface Playback {
  audio: HTMLAudioElement;
  play(): void;
  pause(): void;
  seekTime(position: number): void;
}

// Support varies by browser and action; missing system controls must never
// prevent an article from playing through the in-page controls.
export function mediaControls(player: Playback, { title, hostname, author, artwork }: Metadata) {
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
    seekbackward: ({ seekOffset }) =>
      player.seekTime(player.audio.currentTime - (seekOffset ?? 15)),
    seekforward: ({ seekOffset }) => player.seekTime(player.audio.currentTime + (seekOffset ?? 15)),
    // WebKit replaces its default commands once we register any handlers.
    // Without seekto, iOS shows progress but disables dragging. Keep the
    // command even after synthesis ends, without overriding the native clock.
    seekto: ({ seekTime }) => {
      if (seekTime !== undefined) player.seekTime(seekTime);
    },
  };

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
      const metadata = new MediaMetadata({
        title: title || "Read aloud",
        artist: hostname || "read.samwho.dev",
        album: author || "",
        artwork: [192, 512].map((size) => ({
          src: new URL(`./icon-${size}.png`, location.href).href,
          sizes: `${size}x${size}`,
          type: "image/png",
        })),
      });
      session.metadata = metadata;
      // Artwork never holds up playback. A slow icon must not replace the
      // artwork for a different article or a session that has been closed.
      artwork
        ?.then((src) => {
          if (src && session.metadata === metadata) {
            metadata.artwork = [{ src, sizes: "512x512", type: "image/png" }];
          }
        })
        .catch(() => {}); // Keep the reader icon if artwork isn't supported.
    }
    setActions(true);
  }
  return {
    update() {
      if (!session) return;
      session.playbackState = player.audio.paused ? "paused" : "playing";
    },
    close() {
      if (session) {
        setActions(false);
        session.metadata = null;
        session.playbackState = "none";
      }
      try {
        if (audioSession && previous) audioSession.type = previous;
      } catch {
        /* The platform owns the audio session. */
      }
    },
  };
}
