import { closeVisitStream, openVisitStream } from "./api.js";
import { CANT_PLAY, startStream } from "./webrtc.js";

const START_LIMIT_MS = 15 * 1000;
const STALL_MS = 5 * 1000;
// Ring ends a session after 30 seconds on battery doorbells and 60 on wired
// ones. End ours just before 60, so the wired ones stop cleanly.
const SESSION_LIMIT_MS = 58 * 1000;

const PROBLEMS = {
  403: "Live view is off because DoorCheck lost its connection to Ring. The doorbell's owner can reconnect it in the Ring app.",
  409: "This visit has ended, so live view is off.",
  429: "Ring is busy. Wait a moment, then try again.",
  503: "The doorbell is offline right now, so there's no live view.",
};
const OTHER_PROBLEM = "Live view didn't start. Try again in a moment.";

/**
 * The Watch live button. Video starts only when someone asks for it and stops
 * when they leave, because streaming drains a battery doorbell.
 * Returns { stop } for when the page goes away or the visit ends.
 */
export function setUpLiveView({ token, frame, button, status }) {
  const video = frame.querySelector("video");
  let current = null; // { handle, timers }, or null when nothing is playing

  function end(message, label = "Watch again") {
    const ended = current;
    current = null;
    if (ended) {
      clearTimeout(ended.limit);
      clearInterval(ended.watchdog);
      ended.handle?.stop();
    }
    video.srcObject = null;
    frame.classList.remove("live");
    video.setAttribute("aria-hidden", "true");
    button.textContent = label;
    status.textContent = message;
  }

  async function start() {
    const run = (current = {});
    const isCurrent = () => current === run;
    button.textContent = "Stop";
    status.textContent = "Connecting to the camera…";
    run.limit = setTimeout(() => end(run.handle?.cantPlay ? CANT_PLAY : OTHER_PROBLEM, "Try again"), START_LIMIT_MS);
    try {
      const starting = startStream(video, {
        open: (offer) => {
          run.openedAt = Date.now();
          return openVisitStream(token, offer);
        },
        close: (session) => closeVisitStream(token, session),
        isWanted: isCurrent,
        onState: (state) => {
          if (state === "disconnected" && isCurrent()) stopped(run);
        },
      });
      video.play().catch(() => {}); // while the tap still counts as permission to play
      const handle = await starting;
      if (isCurrent()) run.handle = handle;
      else handle.stop(); // stopped while it was connecting
    } catch (err) {
      if (isCurrent()) end(err.cantPlay ? CANT_PLAY : PROBLEMS[err.status] ?? OTHER_PROBLEM, "Try again");
    }
  }

  video.addEventListener("playing", () => {
    const run = current;
    if (!run || run.playing) return;
    run.playing = true;
    clearTimeout(run.limit);
    run.limit = setTimeout(() => stopped(run), run.openedAt + SESSION_LIMIT_MS - Date.now());
    frame.classList.add("live");
    video.removeAttribute("aria-hidden");
    status.textContent = "Live now, without sound. Ring stops live view after 30 to 60 seconds.";
    watchForStall(run);
  });

  // When Ring ends a session, the last picture stays on screen. Nobody should
  // take that for live, so check that new ones keep coming.
  function watchForStall(run) {
    let seen;
    let changedAt = Date.now();
    run.watchdog = setInterval(async () => {
      const frames = await run.handle?.framesDecoded().catch(() => undefined);
      if (frames === undefined || frames !== seen) {
        seen = frames;
        changedAt = Date.now();
      } else if (Date.now() - changedAt >= STALL_MS) {
        stopped(run);
      }
    }, 1000);
  }

  function stopped(run) {
    if (current !== run) return;
    if (run.playing) end("Live view stopped.");
    else end(run.handle?.cantPlay ? CANT_PLAY : OTHER_PROBLEM, "Try again");
  }

  const stop = () => {
    if (current) end("Live view stopped.");
  };
  const stopWhenHidden = () => {
    if (document.hidden) stop();
  };

  button.addEventListener("click", () => (current ? stop() : start()));
  document.addEventListener("visibilitychange", stopWhenHidden);
  window.addEventListener("pagehide", stop);

  return {
    stop,
    remove() {
      stop();
      document.removeEventListener("visibilitychange", stopWhenHidden);
      window.removeEventListener("pagehide", stop);
    },
  };
}
