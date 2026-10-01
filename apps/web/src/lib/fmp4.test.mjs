import assert from "node:assert/strict";
import test from "node:test";
import { Fmp4Parser } from "./fmp4.ts";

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
