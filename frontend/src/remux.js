/**
 * Turns a run of MPEG-TS segments into one ordinary MP4, without re-encoding.
 *
 * This is the last step of a download (see download.js) and is loaded with a
 * dynamic import() only then, so mux.js and mp4-muxer stay out of the main
 * bundle. It has no browser dependencies — the test in test/remux.test.js runs
 * it in Node over real ffmpeg-made segments.
 *
 * The division of labour:
 *   - mux.js takes the transport stream apart (packets → PES → NAL units, and
 *     it reads the SPS for the picture size);
 *   - this file decides what a sample is and *when* it is, which is where the
 *     real work lies — see "timeline" below;
 *   - mp4-muxer writes the boxes: ftyp, one mdat, then a moov with full sample
 *     tables at the end. Not fragmented, so every player sees a duration and
 *     can seek. The moov trails the media because its size is unknown until
 *     the last sample; that is how a camera writes a file and is fine for a
 *     file on disk (it only matters for progressive playback over HTTP).
 *
 * Timeline. A downloaded playlist has had its ad breaks cut out, and providers
 * splice at #EXT-X-DISCONTINUITY anyway, so the timestamps inside the segments
 * jump — forwards or backwards, by anything. Every segment is therefore placed
 * on one output timeline by a `shift`; when a segment does not start where the
 * last one ended (more than a second out, or going backwards) the shift is
 * recomputed so it starts exactly where the output ended. One shift serves
 * both tracks, so audio and video inside a segment keep the offset they were
 * muxed with. Audio is then laid down by counting samples rather than by
 * trusting each 90 kHz timestamp, which keeps its sample table exact. When it
 * is more than a frame away from where the timestamps say — the two tracks of
 * a segment rarely end at the same instant, so a splice leaves one of them a
 * few dozen milliseconds short — a frame is repeated to close the hole (or
 * dropped to close an overlap) rather than leaving a gap for players to
 * disagree about.
 *
 * Start. mp4-muxer has no edit lists and starts every track's media at zero,
 * which would throw away the offset between the first audio frame and the
 * first picture (B-frames alone put the first picture two frames after the
 * first decode time). So the finished moov is patched: each trak gets an
 * edts/elst that skips the video's initial composition offset and delays
 * whichever track starts later. The file starts at zero and stays in sync.
 *
 * Anything this cannot do faithfully throws, and the caller saves the plain
 * .ts instead: HEVC or any video that is not H.264, audio that is not ADTS
 * AAC, a segment that is not a transport stream, a segment that yields no
 * picture, a mid-stream change of audio format.
 */

import m2ts from "mux.js/lib/m2ts/m2ts.js";
import h264 from "mux.js/lib/codecs/h264.js";
import probe from "mux.js/lib/m2ts/probe.js";
import { Muxer, StreamTarget } from "mp4-muxer";

const CLOCK = 90000;
const WRAP = 2 ** 33;
const JUMP = CLOCK; // a second out of place is a splice, not jitter
const FLUSH_BYTES = 4 * 1024 * 1024;

const STREAM_H264 = 0x1b;
const STREAM_ADTS = 0x0f;
// Carried alongside the programme and safe to leave behind: private sections,
// DSM-CC, ID3 timed metadata, SCTE-35.
const IGNORABLE_STREAMS = new Set([0x05, 0x06, 0x15, 0x86]);
const PRIVATE_PES = 0x06; // also how DVB carries AC-3, so not ignorable alone

const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export class RemuxError extends Error {
  constructor(message) {
    super(message);
    this.name = "RemuxError";
  }
}

// ── bytes ───────────────────────────────────────────────────────────────────

function concat(list, total) {
  const out = new Uint8Array(total ?? list.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of list) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function readUint(bytes, offset, length) {
  let value = 0;
  for (let i = 0; i < length; i += 1) value = value * 256 + bytes[offset + i];
  return value;
}

function writeUint(bytes, offset, length, value) {
  let rest = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    bytes[offset + i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
}

function fourcc(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

/** Exp-Golomb reader, enough for the first few fields of an SPS or slice header. */
function bitReader(bytes, start) {
  let position = start * 8;
  const bit = () => {
    const value = (bytes[position >> 3] >> (7 - (position & 7))) & 1;
    position += 1;
    return value || 0;
  };
  return {
    bit,
    ue() {
      let zeros = 0;
      while (zeros < 32 && bit() === 0) zeros += 1;
      let value = 1;
      for (let i = 0; i < zeros; i += 1) value = value * 2 + bit();
      return value - 1;
    },
  };
}

// ── transport stream ────────────────────────────────────────────────────────

/**
 * Where the 188-byte packets begin. Some CDNs dress a segment up as an image
 * by putting a PNG header in front of it; the transport stream starts wherever
 * three sync bytes line up.
 */
function findSync(bytes) {
  const limit = Math.min(bytes.byteLength - 188, 1 << 20);
  for (let i = 0; i <= limit; i += 1) {
    if (bytes[i] !== 0x47 || bytes[i + 188] !== 0x47) continue;
    if (i + 376 < bytes.byteLength && bytes[i + 376] !== 0x47) continue;
    return i;
  }
  return -1;
}

/** pid → stream_type out of the segment's PMT, or null when it carries none. */
function readProgramMap(bytes, start) {
  let pmtPid = null;
  for (let offset = start; offset + 188 <= bytes.byteLength; offset += 188) {
    if (bytes[offset] !== 0x47) continue;
    const packet = bytes.subarray(offset, offset + 188);
    const type = probe.parseType(packet, pmtPid);
    if (type === "pat") pmtPid = probe.parsePat(packet);
    else if (type === "pmt") {
      const table = probe.parsePmt(packet);
      if (table) return table;
    }
  }
  return null;
}

/** Refuses a programme whose pictures or sound would silently go missing. */
function checkProgram(table) {
  const types = Object.values(table);
  for (const type of types) {
    if (type === STREAM_H264 || type === STREAM_ADTS || IGNORABLE_STREAMS.has(type)) continue;
    throw new RemuxError(`Unsupported stream type 0x${type.toString(16)} in the transport stream.`);
  }
  if (!types.includes(STREAM_H264)) throw new RemuxError("No H.264 video in the transport stream.");
  const hasAudio = types.includes(STREAM_ADTS);
  if (!hasAudio && types.includes(PRIVATE_PES)) {
    throw new RemuxError("Audio is carried as private data, not AAC.");
  }
  return { hasAudio };
}

// ── H.264 ───────────────────────────────────────────────────────────────────

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134]);

function avcConfigurationRecord(spsList, ppsList) {
  const sps = spsList[0];
  const out = [1, sps[1], sps[2], sps[3], 0xff, 0xe0 | spsList.length];
  for (const item of spsList) out.push(item.byteLength >> 8, item.byteLength & 0xff, ...item);
  out.push(ppsList.length);
  for (const item of ppsList) out.push(item.byteLength >> 8, item.byteLength & 0xff, ...item);
  if (HIGH_PROFILES.has(sps[1])) {
    // The record carries the chroma format and bit depths for these profiles.
    const reader = bitReader(sps, 4);
    reader.ue(); // seq_parameter_set_id
    const chroma = reader.ue();
    if (chroma === 3) reader.bit();
    const lumaDepth = reader.ue();
    const chromaDepth = reader.ue();
    if (chroma <= 3 && lumaDepth <= 6 && chromaDepth <= 6) {
      out.push(0xfc | chroma, 0xf8 | lumaDepth, 0xf8 | chromaDepth, 0);
    }
  }
  return new Uint8Array(out);
}

/** True for a slice whose type is I or SI — a picture that needs no other. */
function isIntraSlice(nal) {
  const reader = bitReader(nal, 1);
  reader.ue(); // first_mb_in_slice
  const type = reader.ue() % 5;
  return type === 2 || type === 4;
}

function trimTrailingZeros(nal) {
  let end = nal.byteLength;
  while (end > 1 && nal[end - 1] === 0) end -= 1;
  return end === nal.byteLength ? nal : nal.subarray(0, end);
}

// ── the moov patch ──────────────────────────────────────────────────────────

function childBoxes(bytes, start, end) {
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    const size = readUint(bytes, offset, 4);
    if (size < 8 || offset + size > end) throw new RemuxError("Malformed box in the movie header.");
    boxes.push({ type: fourcc(bytes, offset + 4), start: offset, end: offset + size });
    offset += size;
  }
  return boxes;
}

/** Offsets of timescale and duration inside an mvhd or mdhd, by version. */
function headerFields(bytes, box) {
  const version = bytes[box.start + 8];
  return version === 1
    ? { timescale: box.start + 28, duration: box.start + 32, width: 8 }
    : { timescale: box.start + 20, duration: box.start + 24, width: 4 };
}

function editListBox(entries) {
  const box = new Uint8Array(8 + 8 + 8 + entries.length * 12);
  const text = (offset, value) => { for (let i = 0; i < 4; i += 1) box[offset + i] = value.charCodeAt(i); };
  writeUint(box, 0, 4, box.byteLength);
  text(4, "edts");
  writeUint(box, 8, 4, box.byteLength - 8);
  text(12, "elst");
  writeUint(box, 20, 4, entries.length);
  entries.forEach((entry, index) => {
    const at = 24 + index * 12;
    if (entry.duration >= 2 ** 32 || entry.mediaTime >= 2 ** 31) throw new RemuxError("Edit list out of range.");
    writeUint(box, at, 4, entry.duration);
    writeUint(box, at + 4, 4, entry.mediaTime < 0 ? 0xffffffff : entry.mediaTime);
    writeUint(box, at + 8, 4, 0x00010000);
  });
  return box;
}

/**
 * Adds an edit list to each track and corrects the durations to match.
 * `edits` is keyed by handler ("vide"/"soun"): `delay` in 90 kHz ticks before
 * the track's first presented sample, `mediaTime` in ticks of media to skip.
 */
export function patchMovieHeader(moov, edits) {
  if (fourcc(moov, 4) !== "moov") throw new RemuxError("The movie header is not where it should be.");
  const out = moov.slice();
  const top = childBoxes(out, 8, out.byteLength);
  const mvhd = top.find((box) => box.type === "mvhd");
  if (!mvhd) throw new RemuxError("The movie header has no mvhd.");
  const movie = headerFields(out, mvhd);
  const movieScale = readUint(out, movie.timescale, 4);

  const pieces = [];
  let cursor = 0;
  let longest = 0;

  for (const trak of top.filter((box) => box.type === "trak")) {
    const inTrak = childBoxes(out, trak.start + 8, trak.end);
    const tkhd = inTrak.find((box) => box.type === "tkhd");
    const mdia = inTrak.find((box) => box.type === "mdia");
    const inMdia = mdia ? childBoxes(out, mdia.start + 8, mdia.end) : [];
    const mdhd = inMdia.find((box) => box.type === "mdhd");
    const hdlr = inMdia.find((box) => box.type === "hdlr");
    if (!tkhd || !mdhd || !hdlr) throw new RemuxError("A track is missing its headers.");

    const edit = edits[fourcc(out, hdlr.start + 16)] ?? { delay: 0, mediaTime: 0 };
    const media = headerFields(out, mdhd);
    const mediaScale = readUint(out, media.timescale, 4);
    const mediaDuration = readUint(out, media.duration, media.width);
    const mediaTime = Math.round((edit.mediaTime * mediaScale) / CLOCK);
    const delay = Math.round((edit.delay * movieScale) / CLOCK);
    const shown = Math.max(0, Math.round(((mediaDuration - mediaTime) * movieScale) / mediaScale));

    const tkhdVersion = out[tkhd.start + 8];
    writeUint(out, tkhd.start + (tkhdVersion === 1 ? 36 : 28), tkhdVersion === 1 ? 8 : 4, delay + shown);
    longest = Math.max(longest, delay + shown);

    const entries = [];
    if (delay > 0) entries.push({ duration: delay, mediaTime: -1 });
    entries.push({ duration: shown, mediaTime });
    const edts = editListBox(entries);

    writeUint(out, trak.start, 4, trak.end - trak.start + edts.byteLength);
    pieces.push(out.subarray(cursor, tkhd.end), edts);
    cursor = tkhd.end;
  }

  writeUint(out, movie.duration, movie.width, longest);
  pieces.push(out.subarray(cursor));
  const patched = concat(pieces);
  writeUint(patched, 0, 4, patched.byteLength);
  return patched;
}

// ── the remux ───────────────────────────────────────────────────────────────

/**
 * @param {AsyncIterable<Uint8Array>|Iterable<Uint8Array>} segments
 *   Decrypted MPEG-TS segments in playback order. Consumed one at a time.
 * @param {object}   options
 * @param {Function} options.append  (bytes: Uint8Array) => void|Promise —
 *   receives the file's body in order, a few megabytes at a time.
 * @returns {Promise<{head: Uint8Array, bytes: number, duration: number,
 *   videoSamples: number, audioSamples: number, audioPadding: number, splices: number,
 *   width: number, height: number}>}
 *   `head` is the first bytes of the file (ftyp and the mdat header, which is
 *   only known at the end): the file is `head` followed by everything given to
 *   `append`.
 */
export async function remuxTsToMp4(segments, { append } = {}) {
  if (typeof append !== "function") throw new TypeError("remuxTsToMp4 needs an append callback.");

  // ── output: mp4-muxer writes into this, we hand it on in order ──
  let head = null;
  let written = 0;
  let pending = [];
  let pendingBytes = 0;
  let pendingStart = 0;
  let appended = 0;

  const target = new StreamTarget({
    onData(data, position) {
      if (head === null) {
        if (position !== 0) throw new RemuxError("The muxer did not start at the beginning.");
        head = data;
        written = data.byteLength;
        pendingStart = written;
      } else if (position === written) {
        pending.push(data);
        pendingBytes += data.byteLength;
        written += data.byteLength;
      } else if (position + data.byteLength <= head.byteLength) {
        head.set(data, position); // the mdat size, patched in at the end
      } else {
        throw new RemuxError("The muxer wrote out of order.");
      }
    },
  });

  const flush = async () => {
    if (!pendingBytes) return;
    const bytes = pending.length === 1 ? pending[0] : concat(pending, pendingBytes);
    pending = [];
    pendingStart += pendingBytes;
    pendingBytes = 0;
    appended += bytes.byteLength;
    await append(bytes);
  };

  // ── demux: one pipeline for the whole run, flushed per segment ──
  let videoUnits = [];
  let audioFrames = [];
  let nals = [];
  let adtsRemainder = null;
  let adtsClock = null;

  const packetStream = new m2ts.TransportPacketStream();
  const parseStream = new m2ts.TransportParseStream();
  const elementaryStream = new m2ts.ElementaryStream();
  const nalStream = new h264.H264Stream();
  packetStream.pipe(parseStream).pipe(elementaryStream);
  nalStream.on("data", (nal) => nals.push(nal));

  const onVideoPes = (pes) => {
    nals = [];
    // One PES is one access unit; flushing per PES makes mux.js hand over its
    // last NAL now, rather than with the next picture's timestamps.
    nalStream.push(pes);
    nalStream.flush();
    if (!nals.length) return;
    if (typeof pes.pts !== "number") {
      // A PES with no timestamp continues the picture before it.
      const previous = videoUnits[videoUnits.length - 1];
      if (previous) previous.nals.push(...nals);
      return;
    }
    videoUnits.push({ pts: pes.pts, dts: typeof pes.dts === "number" ? pes.dts : pes.pts, nals });
  };

  const onAudioPes = (pes) => {
    let buffer = pes.data;
    let carried = 0;
    if (adtsRemainder?.byteLength) {
      carried = adtsRemainder.byteLength;
      buffer = concat([adtsRemainder, pes.data]);
    }
    let anchored = false;
    let i = 0;
    while (i + 7 <= buffer.byteLength) {
      if (buffer[i] !== 0xff || (buffer[i + 1] & 0xf6) !== 0xf0) {
        i += 1;
        continue;
      }
      const rateIndex = (buffer[i + 2] & 0x3c) >> 2;
      const headerLength = buffer[i + 1] & 1 ? 7 : 9;
      const frameLength = ((buffer[i + 3] & 0x03) << 11) | (buffer[i + 4] << 3) | (buffer[i + 5] >> 5);
      if (rateIndex >= ADTS_RATES.length || frameLength < headerLength) {
        i += 1;
        continue;
      }
      if (i + frameLength > buffer.byteLength) break;
      // The PES timestamp belongs to the first frame that *starts* in it; a
      // frame finishing here from the last PES keeps the running clock.
      if (!anchored && i >= carried && typeof pes.pts === "number") {
        adtsClock = pes.pts;
        anchored = true;
      }
      if ((buffer[i + 6] & 0x03) !== 0) throw new RemuxError("ADTS frames with several data blocks are not supported.");
      const rate = ADTS_RATES[rateIndex];
      if (adtsClock !== null) {
        audioFrames.push({
          pts: adtsClock,
          data: buffer.slice(i + headerLength, i + frameLength),
          rate,
          rateIndex,
          channels: ((buffer[i + 2] & 1) << 2) | (buffer[i + 3] >> 6),
          objectType: (buffer[i + 2] >> 6) + 1,
        });
        adtsClock += (1024 * CLOCK) / rate;
      }
      i += frameLength;
    }
    adtsRemainder = i < buffer.byteLength ? buffer.slice(i) : null;
  };

  elementaryStream.on("data", (pes) => {
    if (pes.type === "video") onVideoPes(pes);
    else if (pes.type === "audio") onAudioPes(pes);
  });

  // ── state of the output ──
  let muxer = null;
  let hasAudio = false;
  let programKnown = false;
  let parameterSets = { sps: [], pps: [] };
  let picture = null;
  let audioFormat = null;
  let needKey = true;
  let shift = 0;
  let splices = 0;

  let videoBase = 0;      // output time of the first decode timestamp
  let videoCount = 0;
  let videoLast = 0;      // output decode time of the last picture written
  let videoSpan = 3600;   // its duration, as best known
  let audioBase = 0;      // output time of the first audio frame
  let audioCount = 0;
  let audioSamples = 0;   // PCM samples laid down so far
  let audioPadding = 0;   // frames repeated to close a hole
  let lastAudio = null;
  let edits = null;
  let videoMeta = null;
  let audioMeta = null;

  const audioEnd = () => audioBase + (audioSamples * CLOCK) / audioFormat.rate;

  /** Shapes one PES worth of NAL units into an MP4 sample. */
  const buildUnit = (unit) => {
    let key = false;
    let intra = false;
    let hasSps = false;
    let sawSlice = false;
    const kept = [];
    let size = 0;
    for (const nal of unit.nals) {
      const data = trimTrailingZeros(nal.data);
      const type = nal.nalUnitTypeCode;
      if (type === 9 || type === 12 || data.byteLength === 0) continue; // delimiter, filler
      if (type === 7 || type === 8) {
        const list = type === 7 ? parameterSets.sps : parameterSets.pps;
        if (type === 7) {
          hasSps = true;
          if (!picture && nal.config) picture = nal.config;
        }
        const known = list.some((item) => sameBytes(item, data));
        if (!muxer) {
          if (!known) list.push(data.slice());
          continue;
        }
        // Sets the sample entry already declares are redundant; ones it does
        // not (a splice into a different encode) have to travel in band.
        if (known) continue;
      }
      if (type === 5) key = true;
      if ((type === 1 || type === 5) && !sawSlice) {
        sawSlice = true;
        intra = isIntraSlice(data);
      }
      kept.push(data);
      size += 4 + data.byteLength;
    }
    // No IDR but a parameter set and an intra picture: an open-GOP entry
    // point, which is as good a place to start as these streams offer.
    if (!key && hasSps && intra) key = true;
    return { pts: unit.pts, dts: unit.dts, key, kept, size, usable: sawSlice };
  };

  const sampleBytes = (unit) => {
    const out = new Uint8Array(unit.size);
    let offset = 0;
    for (const data of unit.kept) {
      writeUint(out, offset, 4, data.byteLength);
      out.set(data, offset + 4);
      offset += 4 + data.byteLength;
    }
    return out;
  };

  const start = (video, audio) => {
    if (!picture || !parameterSets.sps.length || !parameterSets.pps.length) {
      throw new RemuxError("The video carries no parameter sets.");
    }
    if (hasAudio && !audio.length) throw new RemuxError("The programme declares audio but the first segment has none.");
    const sps = parameterSets.sps[0];
    const hex = (value) => value.toString(16).padStart(2, "0");
    videoMeta = {
      decoderConfig: {
        codec: `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`,
        description: avcConfigurationRecord(parameterSets.sps, parameterSets.pps),
      },
    };
    const options = {
      target,
      fastStart: false,
      // "frameRate" is only ever used as the track's timescale; 90 kHz makes
      // every transport-stream timestamp land on a tick exactly.
      video: { codec: "avc", width: picture.width, height: picture.height, frameRate: CLOCK },
    };
    if (hasAudio) {
      const first = audio[0];
      if (!first.channels) throw new RemuxError("AAC with an in-band channel layout is not supported.");
      audioFormat = { rate: first.rate, rateIndex: first.rateIndex, channels: first.channels, objectType: first.objectType };
      options.audio = { codec: "aac", numberOfChannels: first.channels, sampleRate: first.rate };
      audioMeta = {
        decoderConfig: {
          codec: `mp4a.40.${first.objectType}`,
          numberOfChannels: first.channels,
          sampleRate: first.rate,
          description: new Uint8Array([
            (first.objectType << 3) | (first.rateIndex >> 1),
            ((first.rateIndex & 1) << 7) | (first.channels << 3),
          ]),
        },
      };
    }
    muxer = new Muxer(options);

    const firstTimes = [video[0].dts];
    if (hasAudio) firstTimes.push(audio[0].pts);
    shift = -Math.min(...firstTimes);
    videoBase = video[0].dts + shift;
    if (hasAudio) audioBase = audio[0].pts + shift;

    // Movie time zero is whichever is presented first.
    const videoShown = video[0].pts + shift;
    const origin = hasAudio ? Math.min(videoShown, audioBase) : videoShown;
    edits = {
      vide: { delay: videoShown - origin, mediaTime: Math.max(0, video[0].pts - video[0].dts) },
      soun: { delay: hasAudio ? audioBase - origin : 0, mediaTime: 0 },
    };
  };

  const writeVideo = (unit, next) => {
    const decode = unit.dts + shift - videoBase;
    let span = next ? next.dts - unit.dts : videoSpan;
    if (!(span > 0 && span < CLOCK)) span = videoSpan;
    const offset = Math.max(0, unit.pts - unit.dts);
    muxer.addVideoChunkRaw(
      sampleBytes(unit),
      unit.key ? "key" : "delta",
      ((decode + offset) * 1e6) / CLOCK,
      (span * 1e6) / CLOCK,
      videoMeta,
      (offset * 1e6) / CLOCK,
    );
    videoMeta = undefined;
    videoLast = unit.dts + shift;
    videoSpan = span;
    videoCount += 1;
  };

  const putAudio = (data) => {
    muxer.addAudioChunkRaw(
      data,
      "key",
      (audioSamples * 1e6) / audioFormat.rate,
      (1024 * 1e6) / audioFormat.rate,
      audioMeta,
    );
    audioMeta = undefined;
    audioSamples += 1024;
    audioCount += 1;
  };

  const writeAudio = (frame) => {
    if (frame.rate !== audioFormat.rate || frame.channels !== audioFormat.channels || frame.objectType !== audioFormat.objectType) {
      throw new RemuxError("The audio format changes part-way through.");
    }
    const frameTicks = (1024 * CLOCK) / audioFormat.rate;
    const wanted = frame.pts + shift - audioBase;
    const drift = wanted - (audioSamples * CLOCK) / audioFormat.rate;
    if (drift < -frameTicks) return; // overlaps what is already written
    if (drift > frameTicks) {
      // A hole, typically the few dozen milliseconds by which the two tracks
      // of a segment end apart at a splice. Players honour a long video
      // sample but many just play audio end to end, which would pull every
      // later frame early — so a short hole is filled by repeating the frame
      // before it, and only a long one is left as a gap in the timeline.
      const missing = Math.round(drift / frameTicks);
      if (lastAudio && missing * frameTicks <= CLOCK / 2) {
        for (let i = 0; i < missing; i += 1) putAudio(lastAudio);
        audioPadding += missing;
      } else {
        audioSamples = Math.round((wanted * audioFormat.rate) / CLOCK);
      }
    }
    putAudio(frame.data);
    lastAudio = frame.data;
  };

  const unwrap = (value, reference) => value + WRAP * Math.round((reference - value) / WRAP);

  const processSegment = (index) => {
    const reference = videoUnits[0]?.dts ?? audioFrames[0]?.pts;
    let video = videoUnits.map(buildUnit).filter((unit) => unit.usable);
    const audio = hasAudio ? audioFrames : [];
    videoUnits = [];
    audioFrames = [];
    if (reference === undefined) throw new RemuxError(`Segment ${index + 1} holds no audio or video.`);
    // Timestamps are 33 bits and wrap after 26 hours; inside a segment,
    // everything is brought next to its first timestamp.
    for (const unit of video) {
      unit.dts = unwrap(unit.dts, reference);
      unit.pts = unwrap(unit.pts, unit.dts);
    }
    for (const frame of audio) frame.pts = unwrap(frame.pts, reference);

    let spliced = false;
    if (muxer) {
      if (video.length && videoCount) {
        const at = video[0].dts + shift;
        if (at - (videoLast + videoSpan) > JUMP || at <= videoLast) spliced = true;
      }
      if (audio.length && audioCount && Math.abs(audio[0].pts + shift - audioEnd()) > JUMP) spliced = true;
      if (spliced) needKey = true;
    }

    if (needKey) {
      const first = video.findIndex((unit) => unit.key);
      video = first < 0 ? [] : video.slice(first);
    }
    if (!video.length) throw new RemuxError(`Segment ${index + 1} has no picture to start from.`);

    if (!muxer) {
      start(video, audio);
    } else if (spliced) {
      // Start exactly where the output ended. Whichever track ended later
      // decides, so neither overlaps; the other gets a gap of a few
      // milliseconds, and the pair keep their own offset from each other.
      const candidates = [videoLast + videoSpan - video[0].dts];
      if (audio.length && audioCount) candidates.push(audioEnd() - audio[0].pts);
      shift = Math.max(...candidates);
      splices += 1;
    }
    needKey = false;

    // Interleaved by time, so the chunks in the file alternate as they play.
    let v = 0;
    let a = 0;
    while (v < video.length || a < audio.length) {
      if (a >= audio.length || (v < video.length && video[v].dts <= audio[a].pts)) {
        writeVideo(video[v], video[v + 1]);
        v += 1;
      } else {
        writeAudio(audio[a]);
        a += 1;
      }
    }
  };

  let index = 0;
  for await (const segment of segments) {
    const bytes = segment instanceof Uint8Array ? segment : new Uint8Array(segment);
    const sync = findSync(bytes);
    if (sync < 0) throw new RemuxError(`Segment ${index + 1} is not an MPEG transport stream.`);

    const table = readProgramMap(bytes, sync);
    if (table) {
      const program = checkProgram(table);
      if (programKnown && program.hasAudio !== hasAudio) throw new RemuxError("The audio track appears or disappears part-way through.");
      hasAudio = program.hasAudio;
      programKnown = true;
    } else if (!programKnown) {
      throw new RemuxError("The transport stream has no programme map.");
    }

    adtsRemainder = null;
    adtsClock = null;
    packetStream.push(sync ? bytes.subarray(sync) : bytes);
    packetStream.flush();
    processSegment(index);
    index += 1;

    if (pendingBytes >= FLUSH_BYTES) await flush();
  }

  if (!muxer || !videoCount) throw new RemuxError("There was nothing to remux.");
  if (hasAudio && !audioCount) throw new RemuxError("The audio track came out empty.");

  // Everything still pending — the last chunks and the moov — stays in memory
  // through finalize, because the moov has to be patched before it is passed on.
  await flush();
  muxer.finalize();

  let mdatAt = 0;
  while (mdatAt + 16 <= head.byteLength && fourcc(head, mdatAt + 4) !== "mdat") {
    const size = readUint(head, mdatAt, 4);
    if (size < 8) throw new RemuxError("Malformed file header.");
    mdatAt += size;
  }
  if (mdatAt + 16 > head.byteLength) throw new RemuxError("The file header has no mdat.");
  const mdatSize = readUint(head, mdatAt, 4) === 1 ? readUint(head, mdatAt + 8, 8) : readUint(head, mdatAt, 4);
  const moovAt = mdatAt + mdatSize - pendingStart;
  const tail = concat(pending, pendingBytes);
  pending = [];
  pendingBytes = 0;
  if (moovAt < 0 || moovAt + 8 > tail.byteLength) throw new RemuxError("The movie header is not where it should be.");

  const moov = patchMovieHeader(tail.subarray(moovAt), edits);
  if (moovAt > 0) await append(tail.subarray(0, moovAt));
  await append(moov);
  appended += moovAt + moov.byteLength;

  const top = childBoxes(moov, 8, moov.byteLength);
  const mvhd = headerFields(moov, top.find((box) => box.type === "mvhd"));
  return {
    head,
    bytes: head.byteLength + appended,
    duration: readUint(moov, mvhd.duration, mvhd.width) / readUint(moov, mvhd.timescale, 4),
    videoSamples: videoCount,
    audioSamples: audioCount,
    audioPadding,
    splices,
    width: picture.width,
    height: picture.height,
  };
}
