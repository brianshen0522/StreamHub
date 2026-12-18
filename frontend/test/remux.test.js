import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { remuxTsToMp4, RemuxError } from "../src/remux.js";

// Real segments, made with ffmpeg (libx264 with B-frames + AAC, 160x120, 25 fps,
// 44.1 kHz stereo, 4 s each):
//   a0..a5  one clip, timestamps from ~1.4 s
//   b0..b1  another clip, muxed with -output_ts_offset 500
// a3 is deliberately absent. Played as a0 a1 a2 b0 b1 a4 a5 the timestamps
// jump forward 488 s into b0 and back again into a4 — what a playlist looks
// like after its ad break has been cut out.
const fixture = (name) => new Uint8Array(readFileSync(new URL(`./fixtures/remux/${name}.ts`, import.meta.url)));
const SPLICED = ["a0", "a1", "a2", "b0", "b1", "a4", "a5"];

async function remux(segments) {
  const parts = [];
  const info = await remuxTsToMp4(segments, { append: (bytes) => { parts.push(bytes); } });
  return { info, file: Buffer.concat([info.head, ...parts]) };
}

// ── a small MP4 reader, enough to check what a player would read ────────────

const CONTAINERS = new Set(["moov", "trak", "edts", "mdia", "minf", "stbl"]);

function boxes(file, start = 0, end = file.length) {
  const out = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = file.readUInt32BE(offset);
    let header = 8;
    const type = file.toString("latin1", offset + 4, offset + 8);
    if (size === 1) {
      size = Number(file.readBigUInt64BE(offset + 8));
      header = 16;
    }
    assert.ok(size >= header && offset + size <= end, `box ${type} overruns its parent`);
    const box = { type, start: offset, body: offset + header, end: offset + size };
    if (CONTAINERS.has(type)) box.children = boxes(file, box.body, box.end);
    out.push(box);
    offset += size;
  }
  assert.equal(offset, end, "boxes do not fill their parent exactly");
  return out;
}

const child = (box, type) => box.children.find((item) => item.type === type);

function readTrack(file, trak) {
  const mdia = child(trak, "mdia");
  const stbl = child(child(mdia, "minf"), "stbl");
  const mdhd = child(mdia, "mdhd");
  assert.equal(file[mdhd.body], 0, "mdhd version");
  const timescale = file.readUInt32BE(mdhd.body + 12);

  const stts = child(stbl, "stts");
  const deltas = [];
  for (let i = 0, n = file.readUInt32BE(stts.body + 4); i < n; i += 1) {
    const count = file.readUInt32BE(stts.body + 8 + i * 8);
    const delta = file.readUInt32BE(stts.body + 12 + i * 8);
    deltas.push({ count, delta });
  }

  const elst = child(child(trak, "edts"), "elst");
  const edits = [];
  for (let i = 0, n = file.readUInt32BE(elst.body + 4); i < n; i += 1) {
    edits.push({
      duration: file.readUInt32BE(elst.body + 8 + i * 12),
      mediaTime: file.readInt32BE(elst.body + 12 + i * 12),
    });
  }

  const stco = child(stbl, "stco");
  const offsets = [];
  for (let i = 0, n = file.readUInt32BE(stco.body + 4); i < n; i += 1) offsets.push(file.readUInt32BE(stco.body + 8 + i * 4));

  const stss = child(stbl, "stss");
  return {
    handler: file.toString("latin1", child(mdia, "hdlr").body + 8, child(mdia, "hdlr").body + 12),
    timescale,
    mediaSeconds: file.readUInt32BE(mdhd.body + 16) / timescale,
    trackDuration: file.readUInt32BE(child(trak, "tkhd").body + 20),
    samples: file.readUInt32BE(child(stbl, "stsz").body + 8),
    sttsSamples: deltas.reduce((sum, entry) => sum + entry.count, 0),
    sttsSeconds: deltas.reduce((sum, entry) => sum + entry.count * entry.delta, 0) / timescale,
    longestSample: Math.max(...deltas.map((entry) => entry.delta)) / timescale,
    keyframes: stss ? file.readUInt32BE(stss.body + 4) : null,
    sampleEntry: file.toString("latin1", child(stbl, "stsd").body + 12, child(stbl, "stsd").body + 16),
    edits,
    offsets,
  };
}

function readMovie(file) {
  const top = boxes(file);
  const moov = top.find((box) => box.type === "moov");
  const mdat = top.find((box) => box.type === "mdat");
  assert.ok(moov, "moov present");
  assert.ok(mdat, "mdat present");
  const mvhd = child(moov, "mvhd");
  const movieScale = file.readUInt32BE(mvhd.body + 12);
  const tracks = moov.children.filter((box) => box.type === "trak").map((trak) => readTrack(file, trak));
  return {
    order: top.map((box) => box.type),
    mdat,
    movieScale,
    seconds: file.readUInt32BE(mvhd.body + 16) / movieScale,
    fragmented: moov.children.some((box) => box.type === "mvex") || top.some((box) => box.type === "moof"),
    tracks,
    video: tracks.find((track) => track.handler === "vide"),
    audio: tracks.find((track) => track.handler === "soun"),
  };
}

// ── tests ───────────────────────────────────────────────────────────────────

test("a spliced run of segments becomes one seekable MP4 on a continuous timeline", async () => {
  const { info, file } = await remux(SPLICED.map(fixture));
  const movie = readMovie(file);

  assert.equal(movie.order[0], "ftyp");
  assert.equal(movie.fragmented, false, "a plain MP4, not a fragmented one");
  assert.equal(info.bytes, file.length);
  assert.equal(info.splices, 2, "into the other clip and back out of it");

  // Seven 4-second segments. The 488 s the timestamps skip must not show up.
  assert.ok(Math.abs(movie.seconds - 28) < 0.2, `movie duration ${movie.seconds}`);
  assert.ok(Math.abs(info.duration - movie.seconds) < 0.001);

  assert.equal(movie.tracks.length, 2);
  const { video, audio } = movie;
  assert.equal(video.sampleEntry, "avc1");
  assert.equal(audio.sampleEntry, "mp4a");
  assert.equal(video.samples, 700, "25 fps x 28 s, nothing dropped");
  assert.equal(video.samples, info.videoSamples);
  assert.equal(video.sttsSamples, video.samples);
  assert.equal(audio.samples, info.audioSamples);
  assert.equal(audio.sttsSamples, audio.samples);
  assert.ok(audio.samples > 1190 && audio.samples < 1215, `audio frames ${audio.samples}`);
  assert.equal(video.keyframes, 14, "two per segment — what seeking lands on");
  assert.equal(audio.timescale, 44100);

  // Each track runs the full length, and they end together.
  assert.ok(Math.abs(video.sttsSeconds - 28) < 0.2, `video ${video.sttsSeconds}`);
  assert.ok(Math.abs(audio.sttsSeconds - 28) < 0.2, `audio ${audio.sttsSeconds}`);
  assert.ok(Math.abs(video.trackDuration - audio.trackDuration) / movie.movieScale < 0.1, "tracks end together");

  // No sample is stretched over a hole: a frame is 40 ms, an AAC frame 23 ms.
  assert.ok(video.longestSample < 0.09, `longest video sample ${video.longestSample}`);
  assert.ok(audio.longestSample < 0.03, `longest audio sample ${audio.longestSample}`);
  assert.ok(info.audioPadding <= 4, `${info.audioPadding} audio frames repeated at the splices`);

  // The file starts at zero: the video's edit skips its B-frame offset, and
  // neither track is delayed by more than a frame or two.
  for (const track of movie.tracks) {
    const delay = track.edits.filter((edit) => edit.mediaTime === -1).reduce((sum, edit) => sum + edit.duration, 0);
    assert.ok(delay / movie.movieScale < 0.1, `${track.handler} starts ${delay} ms late`);
    assert.ok(track.edits.at(-1).mediaTime >= 0);
  }
  assert.ok(movie.tracks.some((track) => track.edits.length === 1), "one track starts exactly at zero");
  assert.equal(video.edits.at(-1).mediaTime, 7200, "two frames of composition offset at 90 kHz");

  // Every chunk the tables point at lies inside the mdat.
  for (const offset of [...video.offsets, ...audio.offsets]) {
    assert.ok(offset >= movie.mdat.body && offset < movie.mdat.end, `chunk offset ${offset} outside mdat`);
  }
});

test("an unspliced run keeps its length and reports no splice", async () => {
  const { info, file } = await remux(["a0", "a1", "a2"].map(fixture));
  const movie = readMovie(file);
  assert.equal(info.splices, 0);
  assert.ok(Math.abs(movie.seconds - 12) < 0.2, `movie duration ${movie.seconds}`);
  assert.equal(movie.video.samples, 300);
});

test("segments are taken one at a time from an async source", async () => {
  let live = 0;
  let most = 0;
  async function* source() {
    for (const name of SPLICED) {
      live += 1;
      most = Math.max(most, live);
      yield fixture(name);
      live -= 1;
    }
  }
  const { file } = await remux(source());
  assert.equal(most, 1);
  assert.ok(Math.abs(readMovie(file).seconds - 28) < 0.2);
});

test("a segment hidden behind an image header is still read", async () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  const disguised = ["a0", "a1"].map((name) => Buffer.concat([png, fixture(name)]));
  const { file } = await remux(disguised);
  assert.ok(Math.abs(readMovie(file).seconds - 8) < 0.2);
});

test("what cannot be remuxed faithfully is refused, so the caller keeps the .ts", async () => {
  const run = (segments) => remuxTsToMp4(segments, { append() {} });

  await assert.rejects(run([new TextEncoder().encode("<html>403 Forbidden</html>".repeat(40))]), RemuxError);

  // The same segment with its video declared as HEVC in the PMT.
  const hevc = fixture("a0");
  let patched = false;
  for (let offset = 0; offset + 188 <= hevc.length && !patched; offset += 188) {
    const pid = ((hevc[offset + 1] & 0x1f) << 8) | hevc[offset + 2];
    if (pid !== 0x1000) continue;
    for (let i = offset + 4; i < offset + 185; i += 1) {
      if (hevc[i] === 0x1b && hevc[i + 1] === 0xe1 && hevc[i + 2] === 0x00) {
        hevc[i] = 0x24;
        patched = true;
        break;
      }
    }
  }
  assert.ok(patched, "found the PMT entry to rewrite");
  await assert.rejects(run([hevc]), /Unsupported stream type 0x24/);

  // A segment that opens mid-GOP has no picture to start from.
  const a0 = fixture("a0");
  const headless = a0.slice(Math.floor(a0.length / 188 / 2) * 188);
  await assert.rejects(run([headless]), RemuxError);

  await assert.rejects(run([]), RemuxError);
});
