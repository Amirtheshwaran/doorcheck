// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import { closeStream, fetchPicture, openStream } from "./api.js";
import { dotClass, onlineLabel } from "./devices.js";
import { escapeHtml } from "./html.js";
import { CANT_PLAY, startStream } from "./webrtc.js";

const active = new Map(); // deviceId -> stream handle

const CHECK_HEALTH = "In the Ring app, select this camera and check Device Health for power and Wi-Fi.";
const START_LIMIT_MS = 15 * 1000;
const PICTURE_WAITS_MS = [0, 5000, 10_000];

const pictureTime = (at) =>
  new Date(at).toLocaleString("en-US", { weekday: "long", hour: "numeric", minute: "2-digit" });

// Tell screen readers about a camera. Cameras often drop together, so news that
// comes at the same time is read out as one message.
const news = new Map();
let newsTimer;
function announce(label, text) {
  news.set(label, `${label}: ${text}`);
  clearTimeout(newsTimer);
  newsTimer = setTimeout(() => {
    const el = document.getElementById("tileNews");
    if (el) el.textContent = `${[...news.values()].join(". ")}.`;
    news.clear();
  }, 400);
}

// Create a single video tile, with its video off. `componentId` selects a
// lens for Elite 360 cameras (undefined for single-lens).
//
// Each tile makes its state unmistakable:
//   • LIVE      - red pulsing badge, full-brightness video
//   • STILL     - the last frame frozen as an image after the live feed drops,
//                 dimmed, with a "Signal lost" overlay + Reconnect button
//   • CONNECTING - spinner while (re)establishing the session
//   • OFFLINE   - camera reported offline by Ring; only tried if someone asks,
//                 because Ring's status can be out of date
//   • STOPPED   - not started yet, or stopped with "Stop all video"
// Calls onChange when its state changes. `isCurrent` says whether the page it was
// drawn for is still the one showing. Returns { start, stop, isRunning, isOffline, setOnline }.
export function addTile(grid, device, label, componentId, { onChange, isCurrent }) {
  const key = componentId !== undefined && componentId !== null
    ? `${device.id}__${componentId}`
    : device.id;

  const tile = document.createElement("div");
  tile.className = "tile";
  tile.tabIndex = -1; // the menu's device list moves the focus here
  tile.dataset.key = key;
  tile.innerHTML = `
    <img class="still" alt="" hidden />
    <span class="live-badge" hidden><span class="live-dot"></span>LIVE</span>
    <span class="still-badge" hidden>STILL</span>
    <button type="button" class="fs-btn" title="Fullscreen" aria-label="View ${escapeHtml(label)} fullscreen"><span aria-hidden="true">⛶</span></button>
    <div class="tile-bar">
      <span class="name">${escapeHtml(label)}</span>
      <span class="device-status">
        <span class="${dotClass(device)}"></span>
        <span class="device-state">${onlineLabel(device)}</span>
      </span>
    </div>
    <div class="tile-overlay" hidden>
      <div class="overlay-inner">
        <figure class="last-picture" hidden><img alt="" /><figcaption></figcaption></figure>
        <svg class="overlay-icon" aria-hidden="true" viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 4v6h-6"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
        <span class="overlay-text">Signal lost</span>
        <button type="button" class="reconnect-btn" aria-label="Reconnect ${escapeHtml(label)}">Reconnect</button>
      </div>
    </div>
    <div class="tile-msg"></div>`;
  tile.setAttribute("role", "group");
  tile.setAttribute("aria-label", `${label} - ${onlineLabel(device).toLowerCase()}`);
  grid.appendChild(tile);

  // Added to the page when the video is first started. It has no sound: it's
  // always muted.
  const video = document.createElement("video");
  video.autoplay = video.muted = video.playsInline = true;
  const still = tile.querySelector(".still");
  const msg = tile.querySelector(".tile-msg");
  const liveBadge = tile.querySelector(".live-badge");
  const stillBadge = tile.querySelector(".still-badge");
  const overlay = tile.querySelector(".tile-overlay");

  // `text` overrides the default message for a state (used for the
  // rate-limit countdown).
  const overlayText = tile.querySelector(".overlay-text");
  const reconnect = tile.querySelector(".reconnect-btn");

  const picture = tile.querySelector(".last-picture");
  const pictureImg = picture.querySelector("img");
  const icon = tile.querySelector(".overlay-icon");
  const hidePicture = () => {
    picture.hidden = true;
    icon.removeAttribute("hidden");
    if (pictureImg.src) URL.revokeObjectURL(pictureImg.src);
    pictureImg.removeAttribute("src");
  };

  // Live video didn't work, so show the newest picture Ring has, if any. Trying
  // to watch can make the camera record, and that picture takes a while to arrive.
  const showPicture = async (run) => {
    const isWanted = () => run === attempt && tile.isConnected && tile.dataset.state === "unavailable";
    let found;
    for (const wait of PICTURE_WAITS_MS) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (!isWanted()) return;
      found = await fetchPicture(device.id, componentId).catch(() => null);
      if (found) break;
    }
    if (!found) return;
    if (!isWanted()) return URL.revokeObjectURL(found.url);
    pictureImg.src = found.url;
    pictureImg.alt = `Latest picture from ${label}`;
    const caption = found.takenAt ? `Not live. Latest picture, ${pictureTime(found.takenAt)}` : "Not live. Latest picture";
    picture.querySelector("figcaption").textContent = caption;
    picture.hidden = false;
    icon.setAttribute("hidden", "");
    announce(label, `live view isn't available. Showing the latest picture${found.takenAt ? `, ${pictureTime(found.takenAt)}` : ""}`);
  };

  let online = device.online; // what Ring says, which can be out of date
  let asked = false; // someone chose the button on this camera
  const setState = (state, text) => {
    tile.dataset.state = state;
    hidePicture();
    liveBadge.hidden = state !== "live";
    stillBadge.hidden = state !== "still" && !(state === "stopped" && !still.hidden);
    // The Reconnect overlay covers both a dropped feed and a feed that
    // couldn't start, each with its own guidance.
    overlay.hidden = !["still", "unavailable", "stopped", "offline"].includes(state);
    const action = { stopped: "Start", offline: "Try live video" }[state] ?? "Reconnect";
    reconnect.textContent = action;
    reconnect.setAttribute("aria-label", state === "offline" ? `${action} from ${label}` : `${action} ${label}`);
    // What's wrong → why it matters → where to fix it (Ring UX guide pattern).
    overlayText.textContent =
      state === "unavailable"
        ? text ?? "Live view isn't available right now, so this camera can't show video. " +
          "In the Ring app, select this camera and check Device Health for battery and Wi-Fi. " +
          "Live view can also be turned off for the current Mode, or in Device Settings → Privacy Settings. " +
          "Then select Reconnect."
        : state === "offline"
          ? "Ring says this camera is offline, so live video probably won't start. " + CHECK_HEALTH
          : state === "stopped" ? "Video is off" : "Signal lost";
    if (state === "still") announce(label, "signal lost");
    if (state === "unavailable") announce(label, "live view isn't available");
    if (["unavailable", "offline"].includes(state)) still.hidden = true; // or it would cover the message
    // They asked for this one, so say how it goes. The first load stays quiet.
    if (asked && state === "connecting") announce(label, text ?? "connecting");
    if (asked && state === "live") announce(label, "live");
    if (state !== "connecting") asked = false;
    msg.textContent = state === "connecting" ? text ?? "Connecting…" : "";
    if (state === "live") {
      still.hidden = true;
      video.style.visibility = "visible";
    }
    onChange();
  };

  // Freeze the current frame so a dropped tile shows the last image, not black.
  const freezeFrame = () => {
    try {
      if (video.videoWidth) {
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext("2d").drawImage(video, 0, 0);
        still.src = canvas.toDataURL("image/jpeg", 0.8);
        still.hidden = false;
        video.style.visibility = "hidden";
      }
    } catch (_) {
      /* keep whatever is showing */
    }
  };

  tile.querySelector(".fs-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleFullscreen(tile);
  });

  // Rate-limit backoff (Ring's error-handling guide): wait Retry-After seconds
  // if Ring sent it; otherwise 1s, doubling each time, capped at 60s. Give up
  // after a few tries and show the "unavailable" overlay with Reconnect.
  const MAX_RATE_LIMIT_RETRIES = 5;
  let rateLimitRetries = 0;

  let attempt = 0; // goes up when a newer start or a stop replaces this one
  let startLimit;

  // `reason` is an error, or the stream when no video arrived.
  const giveUp = (reason) => {
    attempt += 1; // a connection that's still being made closes itself
    clearTimeout(startLimit);
    active.get(key)?.stop().catch(() => {});
    active.delete(key);
    let text;
    if (reason?.status === 402) text = "There's no live video while DoorCheck is paused. Once your plan is active, select Reconnect.";
    else if (reason?.status === 429) text = "Ring is busy. Wait a moment, then select Reconnect.";
    else if (reason?.cantPlay) text = CANT_PLAY;
    // Ring isn't consistent about the error it gives for these.
    else if (online === false && [undefined, 502, 503].includes(reason?.status)) {
      text = `Live video didn't start. Ring says this camera is offline. ${CHECK_HEALTH} Then select Reconnect.`;
    }
    setState("unavailable", text);
    if (![402, 403, 429].includes(reason?.status)) showPicture(attempt);
  };

  const connect = async () => {
    const run = ++attempt;
    // The customer may have moved on. The tile stays a moment while the next page loads.
    const isWanted = () => tile.isConnected && isCurrent() && run === attempt;
    if (!isWanted()) return;
    if (!video.isConnected) tile.prepend(video);
    setState("connecting");
    // A camera can accept the connection and never send a picture.
    let stream;
    clearTimeout(startLimit);
    startLimit = setTimeout(async () => {
      const isStarting = () => isWanted() && tile.dataset.state === "connecting";
      // The browser can hold back a video in a background tab, though pictures arrive.
      const pictures = isStarting() && (await stream?.framesDecoded().catch(() => 0));
      if (isStarting()) pictures ? setState("live") : giveUp(stream);
    }, START_LIMIT_MS);
    // Tear down any previous handle for this tile first.
    const prev = active.get(key);
    if (prev) { active.delete(key); await prev.stop().catch(() => {}); }
    if (!isWanted()) return;
    video.addEventListener("playing", () => {
      if (isWanted() && tile.dataset.state === "connecting") setState("live");
    }, { once: true });
    try {
      const starting = startStream(video, {
        audio: true,
        open: (offer) => openStream(device.id, offer, componentId),
        close: closeStream,
        isWanted,
        onState: (s) => {
          if (!isWanted()) return;
          const { state } = tile.dataset;
          if (s === "live" && state === "still") {
            setState("live"); // it came back by itself
          } else if (s === "disconnected" && state === "live") {
            freezeFrame();
            setState("still");
          } else if (s === "disconnected" && state === "connecting") giveUp(stream);
        },
      });
      // Autoplay alone waits until the tile is scrolled into view.
      video.play().catch(() => {});
      stream = await starting;
      if (!isWanted()) {
        // The customer left this page or stopped the video while it was connecting.
        await stream.stop().catch(() => {});
        return;
      }
      active.set(key, stream);
      rateLimitRetries = 0;
    } catch (err) {
      if (!isWanted()) return;
      if (err.status === 429 && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
        const waitSeconds = Math.min(err.retryAfter ?? 2 ** rateLimitRetries, 60);
        rateLimitRetries++;
        clearTimeout(startLimit); // the next try has its own
        setState("connecting", `Ring is busy. Retrying in ${Math.ceil(waitSeconds)}s…`);
        setTimeout(() => isWanted() && connect(), waitSeconds * 1000);
        return;
      }
      giveUp(err);
    }
  };

  const start = (delay = 0) => {
    const run = ++attempt;
    rateLimitRetries = 0;
    setState("connecting");
    setTimeout(() => run === attempt && connect(), delay);
  };
  const stop = () => {
    attempt += 1;
    clearTimeout(startLimit);
    if (tile.dataset.state === "live") freezeFrame();
    setState(online === false ? "offline" : "stopped");
    active.get(key)?.stop().catch(() => {});
    active.delete(key);
  };
  reconnect.addEventListener("click", (e) => {
    e.stopPropagation();
    asked = true;
    start();
    tile.focus(); // the button is hidden while it connects
  });

  // Ring's news about this camera. Leaves a video that's on alone.
  const setOnline = (now) => {
    const { state } = tile.dataset;
    if (now === false && state === "stopped") setState("offline");
    else if (now !== false && online === false && ["offline", "unavailable"].includes(state)) setState("stopped");
    online = now;
  };

  const isRunning = () => ["connecting", "live"].includes(tile.dataset.state);
  setState(online === false ? "offline" : "stopped");
  return {
    start,
    stop,
    isRunning,
    isOffline: () => online === false && !isRunning(),
    setOnline,
  };
}

function toggleFullscreen(el) {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else if (el.requestFullscreen) {
    el.requestFullscreen().catch(() => {});
  }
}

export async function stopAllStreams() {
  const handles = [...active.values()];
  active.clear();
  await Promise.all(handles.map((h) => h.stop().catch(() => {})));
}

window.addEventListener("beforeunload", () => {
  // Best effort: close Ring sessions when the tab closes.
  active.forEach((h) => h.stop());
});
