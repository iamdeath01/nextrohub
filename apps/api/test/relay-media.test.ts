import assert from "node:assert/strict";
import test from "node:test";
import { isInitMediaSegment, isKeyframeMediaSegment } from "../src/relay-media.js";

const u32 = (value: number) => Uint8Array.of(value >>> 24, value >>> 16, value >>> 8, value);
const box = (type: string, ...parts: Uint8Array[]) => {
  const body = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { body.set(part, offset); offset += part.length; }
  const name = new TextEncoder().encode(type);
  const result = new Uint8Array(8 + body.length);
  result.set(u32(result.length)); result.set(name, 4); result.set(body, 8);
  return result;
};
const join = (...parts: Uint8Array[]) => {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
};
const init = join(box("ftyp"), box("moov"));
function trackFragment(trackId: number, nonSync = false) {
  const tfhd = box("tfhd", Uint8Array.of(0, 0, 0, 0x20, ...u32(trackId), 0, nonSync ? 1 : 0, 0, 0));
  const trun = box("trun", Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 1));
  return join(box("moof", box("traf", tfhd, trun)), box("mdat"));
}
function fragment(nonSync = false) { return trackFragment(1, nonSync); }

test("relay helpers recognize init units and only marked sync media fragments", () => {
  assert.equal(isInitMediaSegment(init), true);
  assert.equal(isInitMediaSegment(fragment()), false);
  assert.equal(isKeyframeMediaSegment(fragment()), true);
  assert.equal(isKeyframeMediaSegment(fragment(true)), false);
  assert.equal(isKeyframeMediaSegment(trackFragment(2)), false, "audio-only fragment is not a recovery point");
  const audioTraf = trackFragment(2).slice(8, -8);
  const videoTraf = trackFragment(1).slice(8, -8);
  assert.equal(isKeyframeMediaSegment(join(
    box("moof", audioTraf, videoTraf), box("mdat")
  )), true, "audio-first muxed fragment still finds the video sync sample");
  assert.equal(isKeyframeMediaSegment(box("mdat")), false);
});
