// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

/**
 * Start a WHEP WebRTC stream into a <video> element.
 *
 * The browser creates a recvonly offer, `open` hands the SDP to the backend
 * proxy (which forwards it to Ring's WHEP endpoint) and returns
 * { answerSdp, session }, then we apply the SDP answer. `close` gets that
 * session when it's over.
 *
 *   audio     also receive sound
 *   isWanted  checked before asking Ring for video, in case the viewer has left
 *   onState   called with "live" or "disconnected"
 *
 * Returns a handle with stop(), which closes the peer connection and the Ring
 * session, and framesDecoded().
 */
export async function startStream(videoEl, { open, close, audio = false, isWanted = () => true, onState = () => {} }) {
  // STUN lets the browser learn its public address so it can reach Ring.
  // This is the server Ring's WHEP guide uses. It's a third party that sees
  // the viewer's IP address, so the privacy policy must name it. To avoid it, run
  // your own STUN/TURN server and update both places.
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });

  // We only receive media from the camera.
  pc.addTransceiver("video", { direction: "recvonly" });
  if (audio) pc.addTransceiver("audio", { direction: "recvonly" });

  const remoteStream = new MediaStream();
  videoEl.srcObject = remoteStream;
  pc.ontrack = (event) => remoteStream.addTrack(event.track);

  // Surface the live/dropped state to the UI. "connected" means media is
  // flowing; disconnected/failed/closed mean the live session dropped.
  let closedByUs = false;
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === "connected") onState("live");
    else if ((s === "disconnected" || s === "failed" || s === "closed") && !closedByUs) {
      onState("disconnected");
    }
  };

  let session;
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 5000);

    if (!isWanted()) throw new Error("no longer wanted");
    const answer = await open(pc.localDescription.sdp);
    session = answer.session;
    await pc.setRemoteDescription({ type: "answer", sdp: answer.answerSdp });
  } catch (err) {
    // Don't leak the peer connection (or a Ring session) when setup fails;
    // the caller may retry with a fresh one.
    closedByUs = true;
    pc.close();
    if (session) await close(session).catch(() => {});
    throw err;
  }

  return {
    /** How many pictures have been decoded so far, or undefined if the browser doesn't say. */
    async framesDecoded() {
      const stats = [...(await pc.getStats()).values()];
      return stats.find((s) => s.type === "inbound-rtp" && s.kind === "video")?.framesDecoded;
    },
    async stop() {
      closedByUs = true;
      try {
        pc.getReceivers().forEach((r) => r.track && r.track.stop());
        pc.close();
      } catch (_) {}
      try {
        if (session) await close(session);
      } catch (_) {}
    },
  };
}

// Wait until ICE candidate gathering completes (or a timeout) so the offer SDP
// includes candidates - simplest reliable path without trickle ICE.
function waitForIceGathering(pc, timeoutMs) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    pc.addEventListener("icegatheringstatechange", check);
    setTimeout(done, timeoutMs);
  });
}
