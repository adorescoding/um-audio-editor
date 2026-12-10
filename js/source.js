// Reading audio straight from the file, a piece at a time.
//
// Decoding a whole episode at once needs about 200 MB of memory per channel
// per hour (more while decoding), which a browser tab can't spare for a long
// recording. So the file is never loaded whole. It is read once, start to
// end, to measure the loudness (the envelope everything else works from),
// and after that only the few seconds being played or exported are decoded,
// then let go.
//
// To read from the middle of a compressed file, it has to be split into its
// packets (short frames of compressed audio, ~20 ms each) and decoded from a
// packet a little before the wanted spot. The packet index comes from the
// container: an MP4/M4A's sample table, or the frame headers of an MP3. WAV
// and AIFF need no decoding, just arithmetic. The packets are decoded with
// WebCodecs where the browser has it, otherwise a few seconds at a time with
// decodeAudioData. Anything else (Ogg, FLAC, WebMâ€¦) falls back to decoding
// the whole file at once, which is fine for a short one.
//
// Every source has: sampleRate, numberOfChannels, length (samples),
// duration, `read(s0, s1)` â†’ planar Float32Arrays of exactly s1 - s0 samples
// (zeros past the ends), and `scan(push, onProgress)`, which reads the whole
// file once in order and hands each piece to `push`.

import { EnvelopeBuilder } from './analysis.js';

const SCAN_SECONDS = 30;   // audio per piece of the first read-through
const SCAN_PARALLEL = 6;   // pieces decoded at once during it

export class Unreadable extends Error {}

// Open a file: work out what it is, read it through once, measure it.
// Returns { source, env }. `prefer` is for testing the fallbacks:
// 'legacy' skips WebCodecs, 'whole' skips straight to decoding it all.
export async function loadAudio(file, { onProgress, prefer } = {}) {
  const tries = [];
  if (prefer !== 'whole') {
    let kind = null;
    try { kind = await sniff(file); } catch (e) { console.warn('Could not read the file header:', e); }
    if (kind === 'wav') tries.push(() => openWav(file));
    if (kind === 'aiff') tries.push(() => openAiff(file));
    if (kind === 'mp4' || kind === 'mp3') {
      const open = kind === 'mp4' ? openMp4 : openMp3;
      if (prefer !== 'legacy' && typeof AudioDecoder !== 'undefined') tries.push(() => open(file, 'webcodecs'));
      tries.push(() => open(file, 'legacy'));
    }
  }
  tries.push(() => openWhole(file, onProgress));

  let lastErr = null;
  for (const make of tries) {
    let source;
    try {
      source = await make();
      const env = await measure(source, onProgress);
      return { source, env };
    } catch (e) {
      lastErr = e;
      console.warn(`Reading with ${source?.kind ?? 'one method'} failed, trying the next:`, e);
    }
  }
  if (lastErr instanceof Unreadable) throw lastErr;
  throw new Unreadable("This browser couldn't read that audio file. Try saving it as MP3, M4A or WAV first.");
}

async function measure(source, onProgress) {
  let env = null;
  await source.scan((chunk) => {
    env ||= new EnvelopeBuilder(source.sampleRate, source.numberOfChannels, source.expectedLength || 0);
    env.push(chunk);
  }, onProgress);
  if (!env || !source.length) throw new Error('No audio was found in the file.');
  return env.finish();
}

async function sniff(file) {
  const h = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const s = (a, n) => String.fromCharCode(...h.subarray(a, a + n));
  if ((s(0, 4) === 'RIFF' || s(0, 4) === 'RF64') && s(8, 4) === 'WAVE') return 'wav';
  if (s(0, 4) === 'FORM' && (s(8, 4) === 'AIFF' || s(8, 4) === 'AIFC')) return 'aiff';
  if (['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(s(4, 4))) return 'mp4';
  if (s(0, 3) === 'ID3' || (h[0] === 0xff && (h[1] & 0xe6) === 0xe2)) return 'mp3';
  return null;
}

const zeros = (nc, n) => Array.from({ length: nc }, () => new Float32Array(n));
const ascii = (dv, p, n) => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(dv.getUint8(p + i)); return s; };
const bytesOf = async (file, a, b) => new DataView(await file.slice(a, b).arrayBuffer());

// â”€â”€ Audio already in memory â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// The last resort for formats read no other way, and handy for tests.

export class MemorySource {
  constructor(channels, sampleRate) {
    this.kind = 'memory';
    this.channels = channels;
    this.sampleRate = sampleRate;
    this.numberOfChannels = channels.length;
    this.length = channels[0].length;
    this.duration = this.length / sampleRate;
  }
  async read(s0, s1) {
    const out = zeros(this.numberOfChannels, s1 - s0);
    const a = Math.max(0, s0), b = Math.min(this.length, s1);
    if (b > a) this.channels.forEach((ch, c) => out[c].set(ch.subarray(a, b), a - s0));
    return out;
  }
  async scan(push, onProgress) {
    const step = SCAN_SECONDS * this.sampleRate;
    for (let p = 0; p < this.length; p += step) {
      push(this.channels.map((ch) => ch.subarray(p, Math.min(this.length, p + step))));
      await onProgress?.(Math.min(1, (p + step) / this.length));
    }
  }
}

async function openWhole(file, onProgress) {
  if (file.size > 1.5e9) {
    throw new Unreadable(`That file is ${(file.size / 1e9).toFixed(1)} GB and in a format this browser can only read all at once. ` +
      'Save just the audio from it as MP3, M4A or WAV first.');
  }
  await onProgress?.(0, 'Decoding the whole file (this format can only be read all at once)â€¦');
  const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  const ctx = new Ctx(1, 1, 48000);
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  const channels = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  return new MemorySource(channels, buf.sampleRate);
}

// â”€â”€ WAV and AIFF: plain samples, read by position â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

class PcmSource {
  constructor(file, { dataStart, dataBytes, numberOfChannels, sampleRate, bits, float, bigEndian, signed8 }) {
    this.kind = 'pcm';
    Object.assign(this, { file, dataStart, numberOfChannels, sampleRate, bits, float, bigEndian, signed8 });
    this.bytesPer = bits / 8;
    this.frameBytes = this.bytesPer * numberOfChannels;
    this.length = Math.floor(Math.min(dataBytes, file.size - dataStart) / this.frameBytes);
    this.duration = this.length / sampleRate;
  }

  async read(s0, s1) {
    const nc = this.numberOfChannels;
    const out = zeros(nc, s1 - s0);
    const a = Math.max(0, s0), b = Math.min(this.length, s1);
    if (b <= a) return out;
    const buf = await this.file.slice(this.dataStart + a * this.frameBytes, this.dataStart + b * this.frameBytes).arrayBuffer();
    const n = b - a, off = a - s0;
    if (this.bits === 16 && !this.bigEndian && !this.float) {
      const v = new Int16Array(buf, 0, n * nc);
      for (let c = 0; c < nc; c++) { const o = out[c]; for (let i = 0; i < n; i++) o[off + i] = v[i * nc + c] / 32768; }
      return out;
    }
    const dv = new DataView(buf);
    const le = !this.bigEndian, bp = this.bytesPer;
    let get;
    if (this.float) get = bp === 8 ? (p) => dv.getFloat64(p, le) : (p) => dv.getFloat32(p, le);
    else if (bp === 1) get = this.signed8 ? (p) => dv.getInt8(p) / 128 : (p) => (dv.getUint8(p) - 128) / 128;
    else if (bp === 2) get = (p) => dv.getInt16(p, le) / 32768;
    else if (bp === 3) get = le
      ? (p) => ((dv.getUint8(p) | dv.getUint8(p + 1) << 8 | dv.getInt8(p + 2) << 16)) / 8388608
      : (p) => ((dv.getInt8(p) << 16 | dv.getUint8(p + 1) << 8 | dv.getUint8(p + 2))) / 8388608;
    else get = (p) => dv.getInt32(p, le) / 2147483648;
    for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) out[c][off + i] = get(i * this.frameBytes + c * bp);
    return out;
  }

  async scan(push, onProgress) {
    const step = SCAN_SECONDS * this.sampleRate;
    for (let p = 0; p < this.length; p += step) {
      const q = Math.min(this.length, p + step);
      push(await this.read(p, q));
      await onProgress?.(q / this.length);
    }
  }
}

async function openWav(file) {
  let p = 12, fmt = null;
  while (p + 8 <= file.size) {
    const h = await bytesOf(file, p, p + 8);
    const id = ascii(h, 0, 4);
    let size = h.getUint32(4, true);
    if (id === 'fmt ') {
      const f = await bytesOf(file, p + 8, p + 8 + Math.min(size, 40));
      let format = f.getUint16(0, true);
      if (format === 0xfffe && size >= 26) format = f.getUint16(24, true);
      fmt = { format, numberOfChannels: f.getUint16(2, true), sampleRate: f.getUint32(4, true), bits: f.getUint16(14, true) };
    } else if (id === 'data') {
      if (!fmt) break;
      if (fmt.format !== 1 && fmt.format !== 3) throw new Error(`WAV format ${fmt.format} is compressed`);
      if (![8, 16, 24, 32, 64].includes(fmt.bits)) throw new Error(`${fmt.bits}-bit WAV`);
      // Recorders that were cut off (or files over 4 GB) leave the size wrong: read to the end.
      if (size === 0 || size === 0xffffffff || p + 8 + size > file.size) size = file.size - p - 8;
      return new PcmSource(file, { ...fmt, dataStart: p + 8, dataBytes: size, float: fmt.format === 3, bigEndian: false, signed8: false });
    }
    p += 8 + size + (size & 1);
  }
  throw new Error('No audio data in the WAV file');
}

async function openAiff(file) {
  const isC = ascii(await bytesOf(file, 8, 12), 0, 4) === 'AIFC';
  let p = 12, comm = null;
  while (p + 8 <= file.size) {
    const h = await bytesOf(file, p, p + 8);
    const id = ascii(h, 0, 4);
    const size = h.getUint32(4);
    if (id === 'COMM') {
      const c = await bytesOf(file, p + 8, p + 8 + Math.min(size, 26));
      const exp = (c.getUint16(8) & 0x7fff) - 16383 - 63;
      const sampleRate = Math.round((c.getUint32(10) * 2 ** 32 + c.getUint32(14)) * 2 ** exp);
      const type = isC && size >= 22 ? ascii(c, 18, 4) : 'NONE';
      const ok = { NONE: [false, true], twos: [false, true], sowt: [false, false], fl32: [true, true], FL32: [true, true], fl64: [true, true] }[type];
      if (!ok) throw new Error(`AIFF compression ${type}`);
      comm = { numberOfChannels: c.getUint16(0), bits: type === 'fl64' ? 64 : type.toLowerCase() === 'fl32' ? 32 : c.getUint16(6), sampleRate, float: ok[0], bigEndian: ok[1] };
    } else if (id === 'SSND') {
      if (!comm) break;
      const offset = (await bytesOf(file, p + 8, p + 12)).getUint32(0);
      const dataStart = p + 16 + offset;
      comm.bits = Math.ceil(comm.bits / 8) * 8;
      return new PcmSource(file, { ...comm, dataStart, dataBytes: size - 8 - offset, signed8: true });
    }
    p += 8 + size + (size & 1);
  }
  throw new Error('No audio data in the AIFF file');
}

// â”€â”€ Compressed audio: an index of packets, decoded a stretch at a time â”€â”€

class PacketSource {
  // offsets, sizes: where each packet is in the file. times: when each
  // starts, in seconds, plus one more entry for the end of the last.
  // delay: seconds of encoder priming at the start, not part of the audio.
  constructor(file, { offsets, sizes, times, delay = 0, limit = Infinity, codec, decoder, preroll }) {
    this.kind = `${codec.name} via ${decoder}`;
    Object.assign(this, { file, offsets, sizes, times, delay, limit, codec, decoder, preroll });
    this.count = sizes.length;
    this.sampleRate = codec.sampleRate;      // corrected by the first decode
    this.numberOfChannels = codec.numberOfChannels;
    this.expectedLength = Math.round(Math.min(limit, times[this.count] - delay) * this.sampleRate);
    this.length = 0;
    this.duration = 0;
    this.ctx = null;
  }

  async checkSupport() {
    if (this.decoder !== 'webcodecs') return;
    const res = await AudioDecoder.isConfigSupported(this.config());
    if (!res.supported) throw new Error(`WebCodecs can't decode ${this.codec.codec} here`);
  }

  config() {
    const c = this.codec;
    const cfg = { codec: c.codec, sampleRate: c.sampleRate, numberOfChannels: c.numberOfChannels };
    if (c.description) cfg.description = c.description;
    return cfg;
  }

  // Decode packets k0..k1-1. Returns { start (seconds), data, length }
  // where data[c][0] is the audio at `start`.
  async decode(k0, k1) {
    const bytes = new Uint8Array(await this.file.slice(this.offsets[k0], this.offsets[k1 - 1] + this.sizes[k1 - 1]).arrayBuffer());
    return this.decoder === 'webcodecs' ? this.decodeWebCodecs(bytes, k0, k1) : this.decodeLegacy(bytes, k0, k1);
  }

  decodeWebCodecs(bytes, k0, k1) {
    const t0 = this.times[k0], span = this.times[k1] - t0;
    const base = this.offsets[k0];
    let data = null, length = 0, sr = 0, nc = 0, failed = null;
    const dec = new AudioDecoder({
      output: (ad) => {
        try {
          if (!data) {
            sr = ad.sampleRate; nc = ad.numberOfChannels;
            data = zeros(nc, Math.ceil(span * sr) + 4096);
          }
          const pos = Math.round((ad.timestamp / 1e6 - t0) * sr);
          const n = ad.numberOfFrames;
          if (pos >= 0 && n > 0) {
            if (pos + n > data[0].length) data = data.map((d) => { const g = new Float32Array((pos + n) * 2); g.set(d); return g; });
            for (let c = 0; c < nc; c++) ad.copyTo(data[c].subarray(pos, pos + n), { planeIndex: c, format: 'f32-planar' });
            length = Math.max(length, pos + n);
          }
        } catch (e) { failed = e; }
        ad.close();
      },
      error: (e) => { failed = e; },
    });
    dec.configure(this.config());
    for (let k = k0; k < k1; k++) {
      const a = this.offsets[k] - base;
      dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(this.times[k] * 1e6),
        duration: Math.round((this.times[k + 1] - this.times[k]) * 1e6), data: bytes.subarray(a, a + this.sizes[k]) }));
    }
    return dec.flush().then(() => {
      dec.close();
      if (failed) throw failed;
      if (!data) throw new Error('The decoder gave back no audio');
      this.learn(sr, nc);
      return { start: t0, data, length };
    }, (e) => { try { dec.close(); } catch {} throw failed || e; });
  }

  // Without WebCodecs: hand decodeAudioData a few seconds of packets as a
  // little file of their own. AAC packets get ADTS headers so they stand
  // alone; MP3 frames already do.
  async decodeLegacy(bytes, k0, k1) {
    const c = this.codec;
    let file = bytes;
    if (c.name === 'aac') {
      const out = new Uint8Array(bytes.length + 7 * (k1 - k0));
      let o = 0;
      const base = this.offsets[k0];
      for (let k = k0; k < k1; k++) {
        const a = this.offsets[k] - base, n = this.sizes[k];
        out.set(adtsHeader(c, n), o);
        out.set(bytes.subarray(a, a + n), o + 7);
        o += n + 7;
      }
      file = out.subarray(0, o);
    }
    if (!this.ctx) {
      const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
      this.ctx = new Ctx(1, 1, this.sampleRate);
    }
    const buf = await this.ctx.decodeAudioData(file.slice().buffer);
    const t0 = this.times[k0];
    // A decoder may drop its priming samples from the front; the end of what
    // comes back is the end of the last packet either way, so line it up by that.
    const expected = Math.round((this.times[k1] - t0) * buf.sampleRate);
    const shift = Math.max(0, expected - buf.length);
    const data = Array.from({ length: buf.numberOfChannels }, (_, ch) => buf.getChannelData(ch));
    this.learn(buf.sampleRate, buf.numberOfChannels);
    return { start: t0 + shift / buf.sampleRate, data, length: buf.length };
  }

  learn(sr, nc) {
    if (this.learned) return;
    this.learned = true;
    this.sampleRate = sr;
    this.numberOfChannels = nc;
    this.delaySamples = Math.round(this.delay * sr);
    this.expectedLength = Math.round(Math.min(this.limit, this.times[this.count] - this.delay) * sr);
  }

  // The first packet whose start is after t, minus one: the one holding t.
  packetAt(t) {
    let lo = 0, hi = this.count;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.times[m] <= t) lo = m + 1; else hi = m; }
    return Math.max(0, lo - 1);
  }

  async scan(push, onProgress) {
    await this.checkSupport();
    // Pieces of ~SCAN_SECONDS, each decoded from a few packets early so the
    // decoder has settled by the part that's kept; a few decode at once.
    const pieces = [];
    for (let a = 0; a < this.count;) {
      let b = a + 1;
      while (b < this.count && this.times[b] - this.times[a] < SCAN_SECONDS) b++;
      pieces.push([a, b]);
      a = b;
    }
    const pending = [];
    let next = 0, written = 0;
    const startNext = () => {
      if (next >= pieces.length) return;
      const [a, b] = pieces[next++];
      pending.push(this.decode(Math.max(0, a - this.preroll), b));
    };
    for (let i = 0; i < SCAN_PARALLEL; i++) startNext();
    for (let i = 0; i < pieces.length; i++) {
      const res = await pending.shift();
      startNext();
      const limit = this.limit === Infinity ? Infinity : Math.round(this.limit * this.sampleRate);
      const s = Math.round(res.start * this.sampleRate) - this.delaySamples;   // where res.data[0] belongs
      let from = Math.max(0, written - s);
      let to = Math.min(res.length, limit - s);
      if (s > written && to > 0) {
        // A gap between pieces (shouldn't happen): fill with silence.
        push(zeros(this.numberOfChannels, Math.min(s, limit) - written));
        written = Math.min(s, limit);
      }
      if (to > from) {
        push(res.data.map((d) => d.subarray(from, to)));
        written = s + to;
      }
      await onProgress?.((i + 1) / pieces.length);
    }
    this.length = written;
    this.duration = written / this.sampleRate;
  }

  async read(s0, s1) {
    const out = zeros(this.numberOfChannels, s1 - s0);
    const a = Math.max(0, s0), b = Math.min(this.length, s1);
    if (b <= a) return out;
    const sr = this.sampleRate;
    const k0 = Math.max(0, this.packetAt((a + this.delaySamples) / sr) - this.preroll);
    const k1 = Math.min(this.count, this.packetAt((b + this.delaySamples) / sr) + 2);
    const res = await this.decode(k0, k1);
    const s = Math.round(res.start * sr) - this.delaySamples;
    const from = Math.max(a, s), to = Math.min(b, s + res.length);
    if (to > from) for (let c = 0; c < out.length; c++) out[c].set(res.data[Math.min(c, res.data.length - 1)].subarray(from - s, to - s), from - s0);
    return out;
  }
}

function adtsHeader(c, n) {
  const len = n + 7;
  const profile = ((c.aot === 5 || c.aot === 29) ? 2 : c.aot) - 1;
  const ch = c.channelConfig;
  return [0xff, 0xf1, (profile << 6) | (c.sfi << 2) | ((ch >> 2) & 1), ((ch & 3) << 6) | ((len >> 11) & 3),
    (len >> 3) & 0xff, ((len & 7) << 5) | 0x1f, 0xfc];
}

// â”€â”€ MP4 / M4A â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

function* boxes(dv, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p), hdr = 8;
    const type = ascii(dv, p + 4, 4);
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) return;
    yield { type, start: p + hdr, end: p + size };
    p += size;
  }
}
const child = (dv, box, type) => { for (const b of boxes(dv, box.start, box.end)) if (b.type === type) return b; return null; };
const path = (dv, box, ...types) => types.reduce((b, t) => b && child(dv, b, t), box);

async function findTopBox(file, type) {
  let p = 0;
  while (p + 8 <= file.size) {
    const h = await bytesOf(file, p, Math.min(file.size, p + 16));
    let size = h.getUint32(0), hdr = 8;
    if (size === 1) { size = Number(h.getBigUint64(8)); hdr = 16; } else if (size === 0) size = file.size - p;
    if (ascii(h, 4, 4) === type) return { start: p + hdr, end: p + size };
    if (size < 8) return null;
    p += size;
  }
  return null;
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

async function openMp4(file, decoder) {
  const loc = await findTopBox(file, 'moov');
  if (!loc) throw new Error('No moov box');
  if (loc.end - loc.start > 400e6) throw new Error('moov box too large');
  const dv = new DataView(await file.slice(loc.start, loc.end).arrayBuffer());
  const moov = { start: 0, end: dv.byteLength };
  const mvhd = child(dv, moov, 'mvhd');
  const movieScale = mvhd ? dv.getUint32(mvhd.start + (dv.getUint8(mvhd.start) === 1 ? 20 : 12)) : 0;

  for (const trak of boxes(dv, moov.start, moov.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(dv, trak, 'mdia');
    const hdlr = mdia && child(dv, mdia, 'hdlr');
    if (!hdlr || ascii(dv, hdlr.start + 8, 4) !== 'soun') continue;
    const mdhd = child(dv, mdia, 'mdhd');
    const scale = dv.getUint32(mdhd.start + (dv.getUint8(mdhd.start) === 1 ? 20 : 12));
    const stbl = path(dv, mdia, 'minf', 'stbl');
    if (!stbl) continue;

    // The codec, from the sample description.
    const stsd = child(dv, stbl, 'stsd');
    const e = stsd.start + 8;
    const fourcc = ascii(dv, e + 4, 4);
    const base = e + 8;
    const ver = dv.getUint16(base + 8);
    let numberOfChannels = dv.getUint16(base + 16), sampleRate = dv.getUint32(base + 24) >>> 16;
    if (ver === 2) { sampleRate = Math.round(dv.getFloat64(base + 32)); numberOfChannels = dv.getUint32(base + 40); }
    const entryEnd = e + dv.getUint32(e);
    const kids = { start: base + 28 + (ver === 1 ? 16 : ver === 2 ? 36 : 0), end: entryEnd };
    let codec;
    if (fourcc === 'mp4a') {
      const esds = child(dv, kids, 'esds') || path(dv, kids, 'wave', 'esds');
      if (!esds) throw new Error('mp4a without esds');
      const { oti, asc } = parseEsds(dv, esds);
      if (oti === 0x69 || oti === 0x6b) codec = { name: 'mp3', codec: 'mp3', sampleRate, numberOfChannels };
      else if (oti === 0x40 && asc) codec = { name: 'aac', ...parseAsc(asc, sampleRate, numberOfChannels) };
      else throw new Error(`Unknown MP4 audio type ${oti}`);
    } else if (fourcc === '.mp3' || fourcc === 'mp3 ') {
      codec = { name: 'mp3', codec: 'mp3', sampleRate, numberOfChannels };
    } else {
      throw new Error(`MP4 audio codec ${fourcc}`);
    }

    // Packet sizes, times and places.
    const stsz = child(dv, stbl, 'stsz');
    if (!stsz) throw new Error('No stsz');
    const fixed = dv.getUint32(stsz.start + 4), count = dv.getUint32(stsz.start + 8);
    const sizes = new Uint32Array(count);
    for (let i = 0; i < count; i++) sizes[i] = fixed || dv.getUint32(stsz.start + 12 + i * 4);

    const times = new Float64Array(count + 1);
    const stts = child(dv, stbl, 'stts');
    let i = 0, t = 0;
    for (let k = 0, n = dv.getUint32(stts.start + 4); k < n; k++) {
      const cnt = dv.getUint32(stts.start + 8 + k * 8), delta = dv.getUint32(stts.start + 12 + k * 8);
      for (let j = 0; j < cnt && i < count; j++) { times[i++] = t / scale; t += delta; }
    }
    for (; i <= count; i++) times[i] = t / scale;

    const stco = child(dv, stbl, 'stco'), co64 = child(dv, stbl, 'co64');
    const nChunks = dv.getUint32((stco || co64).start + 4);
    const chunkOff = (c) => (stco ? dv.getUint32(stco.start + 8 + c * 4) : Number(dv.getBigUint64(co64.start + 8 + c * 8)));
    const stsc = child(dv, stbl, 'stsc');
    const nStsc = dv.getUint32(stsc.start + 4);
    const offsets = new Float64Array(count);
    i = 0;
    for (let k = 0; k < nStsc; k++) {
      const first = dv.getUint32(stsc.start + 8 + k * 12) - 1;
      const per = dv.getUint32(stsc.start + 12 + k * 12);
      const last = k + 1 < nStsc ? dv.getUint32(stsc.start + 20 + k * 12) - 1 : nChunks;
      for (let c = first; c < last && i < count; c++) {
        let off = chunkOff(c);
        for (let j = 0; j < per && i < count; j++) { offsets[i] = off; off += sizes[i]; i++; }
      }
    }
    if (i < count) throw new Error('Sample table is short');

    // Encoder priming to skip, and the true length, from the edit list.
    let delay = 0, limit = Infinity;
    const elst = path(dv, trak, 'edts', 'elst');
    if (elst) {
      const v = dv.getUint8(elst.start), n = dv.getUint32(elst.start + 4);
      const edits = [];
      for (let k = 0; k < n; k++) {
        const p = elst.start + 8 + k * (v === 1 ? 20 : 12);
        const dur = v === 1 ? Number(dv.getBigUint64(p)) : dv.getUint32(p);
        const media = v === 1 ? Number(dv.getBigInt64(p + 8)) : dv.getInt32(p + 4);
        if (media >= 0) edits.push({ dur, media });
      }
      if (edits.length) delay = edits[0].media / scale;
      if (edits.length === 1 && movieScale && edits[0].dur > 0) limit = edits[0].dur / movieScale;
    }

    const src = new PacketSource(file, { offsets, sizes, times, delay, limit, codec, decoder, preroll: codec.name === 'mp3' ? 4 : 2 });
    if (decoder === 'legacy' && codec.name === 'aac' && (codec.sfi == null || codec.sfi > 12 || ![1, 2, 3, 4, 5, 29].includes(codec.aot))) {
      throw new Error('This AAC type has no ADTS form');
    }
    return src;
  }
  throw new Error('No audio track');
}

function parseEsds(dv, box) {
  let p = box.start + 4, oti = null, asc = null;
  const len = () => { let n = 0; for (let i = 0; i < 4; i++) { const b = dv.getUint8(p++); n = (n << 7) | (b & 0x7f); if (!(b & 0x80)) break; } return n; };
  while (p < box.end - 1) {
    const tag = dv.getUint8(p++), n = len();
    if (tag === 3) { p += 2; const f = dv.getUint8(p++); if (f & 0x80) p += 2; if (f & 0x40) p += 1 + dv.getUint8(p); if (f & 0x20) p += 2; continue; }
    if (tag === 4) { oti = dv.getUint8(p); p += 13; continue; }
    if (tag === 5) { asc = new Uint8Array(dv.buffer, dv.byteOffset + p, n).slice(); p += n; continue; }
    p += n;
  }
  return { oti, asc };
}

function parseAsc(asc, sampleRate, numberOfChannels) {
  let bit = 0;
  const get = (n) => { let v = 0; for (let i = 0; i < n; i++, bit++) v = (v << 1) | ((asc[bit >> 3] >> (7 - (bit & 7))) & 1); return v; };
  let aot = get(5);
  if (aot === 31) aot = 32 + get(6);
  const sfi = get(4);
  const rate = sfi === 15 ? get(24) : AAC_RATES[sfi];
  const channelConfig = get(4);
  return { codec: `mp4a.40.${aot}`, description: asc, aot, sfi: sfi === 15 ? null : sfi, channelConfig,
    sampleRate: rate || sampleRate, numberOfChannels: channelConfig || numberOfChannels };
}

// â”€â”€ MP3 â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const MP3_KBPS = [
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],   // MPEG-1
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],       // MPEG-2, 2.5
];

function mp3Header(b0, b1, b2, b3) {
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const ver = (b1 >> 3) & 3, layer = (b1 >> 1) & 3, bri = b2 >> 4, sri = (b2 >> 2) & 3;
  if (ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) return null;   // Layer III only
  const v1 = ver === 3;
  const sampleRate = [44100, 48000, 32000][sri] / (v1 ? 1 : ver === 2 ? 2 : 4);
  const kbps = MP3_KBPS[v1 ? 0 : 1][bri];
  const pad = (b2 >> 1) & 1;
  return { v1, ver, sampleRate, mono: (b3 >> 6) === 3, samples: v1 ? 1152 : 576,
    length: Math.floor((v1 ? 144000 : 72000) * kbps / sampleRate) + pad };
}

async function openMp3(file, decoder) {
  // Skip ID3v2 tags at the front.
  let p = 0;
  for (;;) {
    const h = new Uint8Array(await file.slice(p, p + 10).arrayBuffer());
    if (h.length < 10 || String.fromCharCode(h[0], h[1], h[2]) !== 'ID3') break;
    p += 10 + ((h[6] & 0x7f) << 21 | (h[7] & 0x7f) << 14 | (h[8] & 0x7f) << 7 | (h[9] & 0x7f)) + (h[5] & 0x10 ? 10 : 0);
  }

  // Walk the frame headers through the whole file (a quick read: only the
  // headers are looked at).
  const offsets = [], sizes = [];
  let first = null, delay = 0;
  const CH = 4 << 20;
  let buf = new Uint8Array(0), bufAt = p;
  while (p < file.size) {
    if (p + 4 > bufAt + buf.length) {
      buf = new Uint8Array(await file.slice(p, Math.min(file.size, p + CH)).arrayBuffer());
      bufAt = p;
      if (buf.length < 4) break;
    }
    const i = p - bufAt;
    const h = mp3Header(buf[i], buf[i + 1], buf[i + 2], buf[i + 3]);
    const fits = h && (!first || (h.sampleRate === first.sampleRate && h.ver === first.ver));
    if (!fits) {
      if (buf[i] === 0x54 && buf[i + 1] === 0x41 && buf[i + 2] === 0x47) break;   // ID3v1 'TAG' at the end
      p++;   // lost sync (junk between frames): look on
      continue;
    }
    if (!first) {
      // Check the next frame lines up too, so stray bytes aren't taken for a header.
      const n = new Uint8Array(await file.slice(p + h.length, p + h.length + 4).arrayBuffer());
      if (n.length === 4 && !mp3Header(n[0], n[1], n[2], n[3])) { p++; continue; }
      first = h;
      const fr = new Uint8Array(await file.slice(p, p + h.length).arrayBuffer());
      const side = h.v1 ? (h.mono ? 17 : 32) : (h.mono ? 9 : 17);
      const tag = String.fromCharCode(...fr.subarray(4 + side, 8 + side));
      if (tag === 'Xing' || tag === 'Info') {
        // An info frame (no audio). Its LAME extension says how much priming to skip.
        const x = 8 + side, flags = fr[x + 3];
        const lame = x + 4 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
        const enc = lame + 24 <= fr.length ? ((fr[lame + 21] << 4) | (fr[lame + 22] >> 4)) : 576;
        delay = (enc + 529) / h.sampleRate;
        p += h.length;
        continue;
      }
    }
    offsets.push(p);
    sizes.push(Math.min(h.length, file.size - p));
    p += h.length;
  }
  if (!first || !offsets.length) throw new Error('No MP3 frames found');
  const times = new Float64Array(offsets.length + 1);
  for (let k = 0; k <= offsets.length; k++) times[k] = k * first.samples / first.sampleRate;
  const codec = { name: 'mp3', codec: 'mp3', sampleRate: first.sampleRate, numberOfChannels: first.mono ? 1 : 2 };
  return new PacketSource(file, { offsets: Float64Array.from(offsets), sizes: Uint32Array.from(sizes), times, delay, codec, decoder, preroll: 4 });
}
