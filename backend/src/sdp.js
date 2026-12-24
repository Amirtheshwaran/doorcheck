/**
 * Newer Ring cameras only send H.265 video, and refuse an offer without it.
 * Browsers often leave H.265 out even when they can play it, so Ring's live video
 * guide says to add it on the server. A camera that can send H.264 still does.
 * The page tells the viewer if their browser can't play what comes back
 * (frontend/src/webrtc.js).
 */
export function offerH265(sdp) {
  const newline = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith("m=video "));
  if (start < 0) return sdp;
  let end = lines.findIndex((line, i) => i > start && (line.startsWith("m=") || line === ""));
  if (end < 0) end = lines.length;
  if (lines.slice(start, end).some((line) => /^a=rtpmap:\d+ H265\//i.test(line))) return sdp;

  // A number means the same codec in the whole offer, so take one that's free.
  const used = new Set();
  for (const line of lines) {
    const [, formats] = line.match(/^m=\S+ \S+ \S+ (.+)$/) ?? [];
    for (const n of formats?.split(" ") ?? []) used.add(Number(n));
  }
  let type = 127; // the one Ring's guide uses
  while (type >= 96 && used.has(type)) type -= 1;
  if (type < 96) return sdp;

  lines.splice(
    end,
    0,
    `a=rtpmap:${type} H265/90000`,
    `a=fmtp:${type} profile-id=1`,
    `a=rtcp-fb:${type} nack`,
    `a=rtcp-fb:${type} nack pli`
  );
  lines[start] += ` ${type}`;
  return lines.join(newline);
}
