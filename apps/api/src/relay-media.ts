function readBox(data: Uint8Array, offset: number) {
  if (offset + 8 > data.length) return null;
  const view = new DataView(data.buffer, data.byteOffset + offset, data.length - offset);
  const size32 = view.getUint32(0);
  const type = String.fromCharCode(data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]);
  let size = size32;
  let header = 8;
  if (size32 === 1) {
    if (offset + 16 > data.length) return null;
    const wide = view.getBigUint64(8);
    if (wide > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(wide); header = 16;
  }
  if (size < header || offset + size > data.length) return null;
  return { type, start: offset, end: offset + size, header };
}

function childBoxes(data: Uint8Array, start: number, end: number) {
  const boxes: NonNullable<ReturnType<typeof readBox>>[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const box = readBox(data.subarray(0, end), offset);
    if (!box || box.end > end) return [];
    boxes.push(box); offset = box.end;
  }
  return boxes;
}

/** True only when the first sample of an fMP4 media unit is explicitly marked sync. */
export function isKeyframeMediaSegment(input: Uint8Array): boolean {
  let moof: Uint8Array | null = null;
  let offset = 0;
  while (offset + 8 <= input.length) {
    const box = readBox(input, offset);
    if (!box) return false;
    if (box.type === "moof") { moof = input.subarray(box.start, box.end); break; }
    offset = box.end;
  }
  if (!moof) return false;
  const outer = readBox(moof, 0);
  if (!outer) return false;
  for (const traf of childBoxes(moof, outer.header, outer.end)) {
    if (traf.type !== "traf") continue;
    const children = childBoxes(moof, traf.start + traf.header, traf.end);
    let defaultFlags: number | undefined;
    let trackId: number | undefined;
    for (const box of children) {
      if (box.type !== "tfhd") continue;
      const base = box.start + box.header;
      if (base + 8 > box.end) continue;
      trackId = new DataView(moof.buffer, moof.byteOffset + base + 4, 4).getUint32(0);
      const flags = (moof[base + 1] << 16) | (moof[base + 2] << 8) | moof[base + 3];
      let cursor = base + 8;
      if (flags & 0x000001) cursor += 8;
      if (flags & 0x000002) cursor += 4;
      if (flags & 0x000008) cursor += 4;
      if (flags & 0x000010) cursor += 4;
      if ((flags & 0x000020) && cursor + 4 <= box.end) defaultFlags = new DataView(moof.buffer, moof.byteOffset + cursor, 4).getUint32(0);
    }
    // The relay wire contract assigns track 1 to video and track 2 to audio.
    // AAC samples can carry flags that look like keyframes; they aren't video recovery points.
    if (trackId !== 1) continue;
    for (const box of children) {
      if (box.type !== "trun") continue;
      const base = box.start + box.header;
      if (base + 8 > box.end) continue;
      const flags = (moof[base + 1] << 16) | (moof[base + 2] << 8) | moof[base + 3];
      if (new DataView(moof.buffer, moof.byteOffset + base + 4, 4).getUint32(0) === 0) continue;
      let cursor = base + 8;
      if (flags & 0x000001) cursor += 4;
      let sampleFlags = defaultFlags;
      if (flags & 0x000004) {
        if (cursor + 4 > box.end) continue;
        sampleFlags = new DataView(moof.buffer, moof.byteOffset + cursor, 4).getUint32(0);
      } else {
        if (flags & 0x000100) cursor += 4;
        if (flags & 0x000200) cursor += 4;
        if (flags & 0x000400) {
          if (cursor + 4 > box.end) continue;
          sampleFlags = new DataView(moof.buffer, moof.byteOffset + cursor, 4).getUint32(0);
        }
      }
      return sampleFlags !== undefined && (sampleFlags & 0x00010000) === 0;
    }
  }
  return false;
}

export function isInitMediaSegment(input: Uint8Array): boolean {
  let hasFtyp = false;
  let hasMoov = false;
  let offset = 0;
  while (offset + 8 <= input.length) {
    const box = readBox(input, offset);
    if (!box) return false;
    hasFtyp ||= box.type === "ftyp";
    hasMoov ||= box.type === "moov";
    offset = box.end;
  }
  return hasFtyp && hasMoov;
}
