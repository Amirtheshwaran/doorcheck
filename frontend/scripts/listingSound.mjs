// The video's sound: a quiet chord bed, a doorbell, and a phone's ping, all
// made from sine waves here, so there's no recording to license.

const RATE = 48000;

export function soundtrack(seconds, { doorbell, ping, lift }) {
  const length = Math.round(seconds * RATE);
  const left = new Float32Array(length);
  const right = new Float32Array(length);

  function note(at, frequency, { volume, attack, decay, pan = 0, partials = [1] }) {
    const from = Math.round(at * RATE);
    const until = Math.min(length, from + Math.round((attack + decay * 6) * RATE));
    for (let i = Math.max(0, from); i < until; i += 1) {
      const t = (i - from) / RATE;
      const shape = t < attack ? t / attack : Math.exp(-(t - attack) / decay);
      let value = 0;
      partials.forEach((amount, n) => (value += amount * Math.sin(2 * Math.PI * frequency * (n + 1) * t)));
      left[i] += value * shape * volume * (1 - pan);
      right[i] += value * shape * volume * (1 + pan);
    }
  }

  // Each chord swells in and overlaps the next.
  const chord = (at, notes, volume = 0.028) =>
    notes.forEach((f, n) => {
      const pan = (n % 2 ? 1 : -1) * 0.35;
      note(at, f, { volume, attack: 1.8, decay: 1.6, pan, partials: [1, 0.35, 0.12] });
      note(at, f * 1.003, { volume: volume * 0.7, attack: 2.1, decay: 1.6, pan: -pan, partials: [1, 0.2] });
    });
  const LOW = [110, 164.81, 220, 261.63]; // A minor: waiting
  const OPEN = [[87.31, 174.61, 220, 329.63], [130.81, 196, 261.63, 329.63], [98, 196, 246.94, 293.66]]; // F, C, G: help
  for (let t = 0; t < lift - 1; t += 3.6) chord(t, LOW, 0.022);
  for (let t = lift, n = 0; t < seconds - 2; t += 3.7, n += 1) chord(t, OPEN[n % 3]);
  chord(seconds - 4.2, OPEN[1], 0.03);

  const bell = { volume: 0.1, attack: 0.004, decay: 0.75, partials: [1, 0.3, 0.12, 0.05] };
  note(doorbell, 659.26, bell);
  note(doorbell + 0.62, 523.25, { ...bell, decay: 1 });
  note(ping, 1046.5, { volume: 0.06, attack: 0.003, decay: 0.22, partials: [1, 0.15] });
  note(ping + 0.11, 1568, { volume: 0.05, attack: 0.003, decay: 0.3, partials: [1, 0.1] });

  const wav = Buffer.alloc(44 + length * 4);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + length * 4, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(length * 4, 40);
  for (let i = 0; i < length; i += 1) {
    const fade = Math.min(1, (length - i) / (RATE * 1.2), i / (RATE * 0.05));
    wav.writeInt16LE(Math.round(Math.tanh(left[i] * fade) * 32767), 44 + i * 4);
    wav.writeInt16LE(Math.round(Math.tanh(right[i] * fade) * 32767), 46 + i * 4);
  }
  return wav;
}
