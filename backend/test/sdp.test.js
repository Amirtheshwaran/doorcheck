import test from "node:test";
import assert from "node:assert/strict";
import { offerH265 } from "../src/sdp.js";
import { summarizeRingError } from "../src/ringClient.js";

const VIDEO = ["m=video 9 UDP/TLS/RTP/SAVPF 96", "a=mid:0", "a=recvonly", "a=rtpmap:96 H264/90000"];
const AUDIO = ["m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:1", "a=recvonly", "a=rtpmap:111 opus/48000/2"];
const sdp = (...lines) => ["v=0", "s=-", ...lines, ""].join("\r\n");
const h265 = (n) => [`a=rtpmap:${n} H265/90000`, `a=fmtp:${n} profile-id=1`, `a=rtcp-fb:${n} nack`, `a=rtcp-fb:${n} nack pli`];

test("H.265 is added to the video part of an offer, and nothing else changes", () => {
  const video = [`${VIDEO[0]} 127`, ...VIDEO.slice(1), ...h265(127)];
  assert.equal(offerH265(sdp(...VIDEO)), sdp(...video));
  assert.equal(offerH265(sdp(...VIDEO, ...AUDIO)), sdp(...video, ...AUDIO));
  assert.equal(offerH265(sdp(...AUDIO, ...VIDEO)), sdp(...AUDIO, ...video));
});

test("an offer that already has H.265, or has no video, stays as it is", () => {
  const already = sdp("m=video 9 UDP/TLS/RTP/SAVPF 96 49", ...VIDEO.slice(1), "a=rtpmap:49 H265/90000");
  assert.equal(offerH265(already), already);
  assert.equal(offerH265(sdp(...AUDIO)), sdp(...AUDIO));
});

test("a number the offer already uses isn't used again", () => {
  const taken = offerH265(sdp("m=video 9 UDP/TLS/RTP/SAVPF 96 127", ...VIDEO.slice(1), "m=audio 9 UDP/TLS/RTP/SAVPF 111 126"));
  assert.match(taken, /m=video 9 UDP\/TLS\/RTP\/SAVPF 96 127 125\r\n/);
  assert.match(taken, /a=rtpmap:125 H265\/90000/);
  const full = sdp(`m=video 9 UDP/TLS/RTP/SAVPF ${Array.from({ length: 32 }, (_, i) => 96 + i).join(" ")}`);
  assert.equal(offerH265(full), full);
});

test("the log says why Ring refused, but not the details", () => {
  const refused = { errors: [{ code: "UNSUPPORTED_HEVC_SDP_OFFER", detail: "device abc123", status: "400" }] };
  assert.equal(summarizeRingError(400, JSON.stringify(refused)), "400 UNSUPPORTED_HEVC_SDP_OFFER");
  assert.equal(summarizeRingError(503, JSON.stringify({ errors: [{ title: "Device Unavailable" }] })), "503 Device Unavailable");
});
