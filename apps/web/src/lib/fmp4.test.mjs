import assert from "node:assert/strict";
import test from "node:test";
import { Fmp4Parser, RelayMediaQueue } from "./fmp4.ts";

const u32 = value => Uint8Array.of(value >>> 24, value >>> 16, value >>> 8, value);
const box = (type, ...parts) => {
  const body = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { body.set(part, offset); offset += part.length; }
  return new Uint8Array([...u32(body.length + 8), ...new TextEncoder().encode(type), ...body]);
};
const join = parts => {
  const body = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { body.set(part, offset); offset += part.length; }
  return body;
};

function fixture() {
  const ftyp = box("ftyp", Uint8Array.of(0, 0, 0, 0));
  const moov = box("moov");
  const tfhd = box("tfhd", Uint8Array.of(0, 0, 0, 0x20, 0, 0, 0, 1, 0, 0, 0, 0));
  const trun = box("trun", Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 1));
  const moof = box("moof", box("traf", tfhd, trun));
  return [ftyp, moov, moof, box("mdat", Uint8Array.of(7, 8, 9))];
}

test("fragmented MP4 parser assembles init and keyframe media across arbitrary chunks", () => {
  const parser = new Fmp4Parser();
  const source = join(fixture());
  const units = [];
  for (let offset = 0; offset < source.length; offset += 5) units.push(...parser.push(source.slice(offset, offset + 5)));
  assert.deepEqual(units.map(unit => unit.kind), ["init", "media"]);
  assert.equal(units[0].keyframe, false);
  assert.equal(units[1].keyframe, true);
  assert.equal(units[1].bytes.length, fixture()[2].length + fixture()[3].length);
});

test("parser recognizes a fresh encoder initialization after a complete media fragment", () => {
  const parser = new Fmp4Parser();
  const source = join([...fixture(), ...fixture()]);
  const units = [];
  for (let offset = 0; offset < source.length; offset += 7) units.push(...parser.push(source.slice(offset, offset + 7)));
  assert.deepEqual(units.map(unit => unit.kind), ["init", "media", "init", "media"]);
  assert.deepEqual(units[2].bytes, units[0].bytes);
  assert.equal(units[3].keyframe, true);
});

test("parser rejects an encoder restart before the preceding media fragment is complete", () => {
  const parser = new Fmp4Parser();
  const [ftyp, moov, moof] = fixture();
  parser.push(join([ftyp, moov]));
  parser.push(moof);
  assert.throws(() => parser.push(join([ftyp, moov])), /previous media fragment completed/);
});

test("fragments with a non-sync first sample are not marked safe to skip", () => {
  const parser = new Fmp4Parser();
  const [ftyp, moov] = fixture();
  const tfhd = box("tfhd", Uint8Array.of(0, 0, 0, 0x20, 0, 0, 0, 1, 0, 1, 0, 0));
  const trun = box("trun", Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 1));
  const moof = box("moof", box("traf", tfhd, trun));
  const units = parser.push(join([ftyp, moov, moof, box("mdat")]));
  assert.equal(units[1].keyframe, false);
});

test("audio sync samples do not qualify a fragment as a video recovery point", () => {
  const track = (id, nonSync) => box("traf",
    box("tfhd", Uint8Array.of(0,0,0,0x20,0,0,0,id,0,nonSync?1:0,0,0)),
    box("trun", Uint8Array.of(0,0,0,0,0,0,0,1)));
  const parse = (...tracks) => new Fmp4Parser().push(join([box("ftyp"),box("moov"),box("moof",...tracks),box("mdat")]))[1].keyframe;
  assert.equal(parse(track(2,false)), false);
  assert.equal(parse(track(2,false),track(1,true)), false);
  assert.equal(parse(track(2,false),track(1,false)), true);
});

test("a new relay init isolates the old queue and rejects late old-generation callbacks", () => {
  const queue = new RelayMediaQueue();
  const init = { kind: "init", bytes: Uint8Array.of(1, 2, 3), keyframe: false };
  const oldMedia = { kind: "media", bytes: Uint8Array.of(4, 5), keyframe: true };
  const oldGeneration = queue.begin(init, 0);
  queue.enqueue(oldGeneration, oldMedia, 1);
  queue.markInitAppended(oldGeneration);

  // A same-byte init is still a valid encoder restart: timestamps restart at zero.
  const nextGeneration = queue.begin({ ...init, bytes: init.bytes.slice() }, 2);
  assert.notEqual(nextGeneration, oldGeneration);
  assert.deepEqual(queue.snapshot(nextGeneration, 3), { queueBytes: 3, queueAgeMs: 0, droppedSegments: 0 });
  assert.equal(queue.enqueue(oldGeneration, oldMedia, 4).accepted, false);
  assert.equal(queue.take(oldGeneration), null);
  assert.deepEqual(queue.take(nextGeneration), { unit: { ...init, bytes: init.bytes.slice() }, queuedAt: 2 });
  assert.equal(queue.markInitAppended(oldGeneration), false);
  assert.equal(queue.markInitAppended(nextGeneration), true);
  assert.equal(queue.enqueue(nextGeneration, oldMedia, 5).accepted, true);
  assert.deepEqual(queue.take(nextGeneration), { unit: oldMedia, queuedAt: 5 });
});

test("relay queue catch-up keeps the init and newest keyframe while dropping stale media", () => {
  const queue = new RelayMediaQueue();
  const init = { kind: "init", bytes: Uint8Array.of(1), keyframe: false };
  const media = (value, keyframe) => ({ kind: "media", bytes: Uint8Array.of(value), keyframe });
  const generation = queue.begin(init, 0);
  queue.enqueue(generation, media(2, true), 0);
  queue.enqueue(generation, media(3, false), 10);
  const newestKeyframe = media(4, true);
  queue.enqueue(generation, newestKeyframe, 600);
  assert.deepEqual(queue.snapshot(generation, 600), { queueBytes: 2, queueAgeMs: 0, droppedSegments: 2 });
  assert.equal(queue.take(generation).unit.kind, "init");
  queue.markInitAppended(generation);
  assert.equal(queue.take(generation).unit, newestKeyframe);
  assert.equal(queue.take(generation), null);
});
