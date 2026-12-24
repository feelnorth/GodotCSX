'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Deterministic, 100% self-authored non-music diagnostic PCM WAV cue:
// 16-bit mono PCM @ 16,000 Hz, duration 0.60 s (~0.018 MB), two crisp diagnostic beeps (880 Hz + 1320 Hz).
function generateTestAudioCueWav({
  sampleRate = 16000,
  durationSec = 0.6,
  amplitude = 0.45,
} = {}) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = Math.round(sampleRate * durationSec);
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);
  const buffer = Buffer.alloc(44 + dataSize);

  // RIFF header
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  // fmt chunk
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28); // byte rate
  buffer.writeUInt16LE(numChannels * (bitsPerSample / 8), 32); // block align
  buffer.writeUInt16LE(bitsPerSample, 34);
  // data chunk
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);

  const fadeSamples = Math.round(sampleRate * 0.01);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    let freq = 0;
    let segStart = 0;
    let segEnd = 0;
    if (t >= 0.0 && t < 0.18) {
      freq = 880;
      segStart = 0;
      segEnd = Math.round(sampleRate * 0.18);
    } else if (t >= 0.28 && t < 0.50) {
      freq = 1320;
      segStart = Math.round(sampleRate * 0.28);
      segEnd = Math.round(sampleRate * 0.50);
    }
    let sample = 0;
    if (freq > 0) {
      let env = 1.0;
      const into = i - segStart;
      const remain = segEnd - i;
      if (into < fadeSamples) env = into / fadeSamples;
      else if (remain < fadeSamples) env = Math.max(0, remain / fadeSamples);
      sample = Math.sin(2 * Math.PI * freq * t) * amplitude * env;
    }
    const clamped = Math.max(-1, Math.min(1, sample));
    buffer.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return {
    buffer,
    sampleRate,
    durationSec,
    numChannels,
    bitsPerSample,
    numSamples,
  };
}

function writeTestAudioCueWav(outputPath) {
  const resolved = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const generated = generateTestAudioCueWav();
  fs.writeFileSync(resolved, generated.buffer);
  return { path: resolved, ...generated };
}

if (require.main === module) {
  const out = process.argv[2] || path.join(__dirname, 'assets', 'stage1-test-cue.wav');
  const res = writeTestAudioCueWav(out);
  console.log(JSON.stringify({
    path: res.path,
    bytes: res.buffer.length,
    mb: Number((res.buffer.length / 1048576).toFixed(4)),
    sampleRate: res.sampleRate,
    durationSec: res.durationSec,
  }, null, 2));
}

module.exports = { generateTestAudioCueWav, writeTestAudioCueWav };
