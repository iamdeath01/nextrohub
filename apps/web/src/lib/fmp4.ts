export type Fmp4Unit = { kind: "init" | "media"; bytes: Uint8Array; keyframe: boolean };

const MAX_BOX_SIZE = 32 * 1024 * 1024;

function join(parts: Uint8Array[]) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.byteLength; }
  return result;
}

type Box = { type: string; start: number; end: number; header: number };

function boxAt(data: Uint8Array, offset: number): Box | null {
  if (data.length - offset < 8) return null;
  const view = new DataView(data.buffer, data.byteOffset + offset, data.length - offset);
  const size32 = view.getUint32(0);
  const type = String.fromCharCode(data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]);
  let size = size32;
  let header = 8;
  if (size32 === 1) {
    if (data.length - offset < 16) return null;
    const wide = view.getBigUint64(8);
    if (wide > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("MP4 box is too large");
    size = Number(wide); header = 16;
  } else if (size32 === 0) {
    return null; // Live fragmented MP4 should use finite box sizes.
  }
  if (size < header || size > MAX_BOX_SIZE) throw new Error("Invalid MP4 box size");
  if (data.length - offset < size) return null;
  return { type, start: offset, end: offset + size, header };
}

function childBoxes(data: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const box = boxAt(data.subarray(0, end), offset);
    if (!box || box.end > end) break;
    boxes.push(box); offset = box.end;
  }
  return boxes;
}

function firstSampleIsSync(moof: Uint8Array): boolean {
  const outer = boxAt(moof, 0);
  if (!outer || outer.type !== "moof") return false;
  for (const traf of childBoxes(moof, outer.start + outer.header, outer.end)) {
    if (traf.type !== "traf") continue;
    const children = childBoxes(moof, traf.start + traf.header, traf.end);
    let defaultFlags: number | undefined;
    let videoTrack = false;
    for (const box of children) {
      if (box.type !== "tfhd") continue;
      const offset = box.start + box.header;
      if (offset + 8 > box.end) continue;
      // The host's relay contract maps video first (track 1), AAC second.
      // Audio sync flags must never make a dependent video fragment skippable.
      videoTrack = new DataView(moof.buffer, moof.byteOffset + offset + 4, 4).getUint32(0) === 1;
      const flags = (moof[offset + 1] << 16) | (moof[offset + 2] << 8) | moof[offset + 3];
      let cursor = offset + 8; // full-box header and track_ID
      if (flags & 0x000001) cursor += 8;
      if (flags & 0x000002) cursor += 4;
      if (flags & 0x000008) cursor += 4;
      if (flags & 0x000010) cursor += 4;
      if ((flags & 0x000020) && cursor + 4 <= box.end) defaultFlags = new DataView(moof.buffer, moof.byteOffset + cursor, 4).getUint32(0);
    }
    if (!videoTrack) continue;
    for (const box of children) {
      if (box.type !== "trun") continue;
      const offset = box.start + box.header;
      if (offset + 8 > box.end) continue;
      const flags = (moof[offset + 1] << 16) | (moof[offset + 2] << 8) | moof[offset + 3];
      const sampleCount = new DataView(moof.buffer, moof.byteOffset + offset + 4, 4).getUint32(0);
      if (!sampleCount) continue;
      let cursor = offset + 8;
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
      if (sampleFlags !== undefined) return (sampleFlags & 0x00010000) === 0;
    }
  }
  return false;
}

/** Reassembles arbitrary WebSocket chunks into valid MSE init/media segments. */
export class Fmp4Parser {
  private pending = new Uint8Array();
  private initParts: Uint8Array[] = [];
  private prefixParts: Uint8Array[] = [];
  private fragmentParts: Uint8Array[] = [];
  private initialized = false;

  push(chunk: Uint8Array): Fmp4Unit[] {
    this.pending = join([this.pending, chunk]);
    const units: Fmp4Unit[] = [];
    let offset = 0;
    while (true) {
      const box = boxAt(this.pending, offset);
      if (!box) break;
      const bytes = this.pending.slice(box.start, box.end);
      offset = box.end;
      if (this.initialized && box.type === "ftyp") {
        if (this.fragmentParts.length) throw new Error("New initialization segment arrived before the previous media fragment completed");
        this.initialized = false;
        this.initParts = [];
        this.prefixParts = [];
        this.fragmentParts = [];
      }
      if (!this.initialized) {
        this.initParts.push(bytes);
        if (box.type === "moov") {
          this.initialized = true;
          units.push({ kind: "init", bytes: join(this.initParts), keyframe: false });
          this.initParts = [];
        }
        continue;
      }
      if (box.type === "moof") {
        if (this.fragmentParts.length) throw new Error("Incomplete media fragment before next moof");
        this.fragmentParts = [...this.prefixParts, bytes];
        this.prefixParts = [];
      } else if (this.fragmentParts.length) {
        this.fragmentParts.push(bytes);
        if (box.type === "mdat") {
          const fragment = join(this.fragmentParts);
          const moof = this.fragmentParts.find(part => part.byteLength >= 8 && String.fromCharCode(...part.subarray(4, 8)) === "moof");
          units.push({ kind: "media", bytes: fragment, keyframe: moof ? firstSampleIsSync(moof) : false });
          this.fragmentParts = [];
        }
      } else {
        this.prefixParts.push(bytes);
      }
    }
    this.pending = this.pending.slice(offset);
    return units;
  }
}

export type RelayQueuedUnit = { unit: Fmp4Unit; queuedAt: number };

export class RelayMediaQueue {
  private generation = 0;
  private queue: RelayQueuedUnit[] = [];
  private queueBytes = 0;
  private initAppended = false;
  private droppedSegments = 0;

  begin(init: Fmp4Unit, queuedAt: number): number {
    if (init.kind !== "init") throw new Error("A relay media generation must begin with an initialization segment");
    this.generation += 1;
    this.queue = [{ unit: init, queuedAt }];
    this.queueBytes = init.bytes.byteLength;
    this.initAppended = false;
    this.droppedSegments = 0;
    return this.generation;
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation;
  }

  enqueue(generation: number, unit: Fmp4Unit, queuedAt: number): { accepted: boolean; shouldClose: boolean } {
    if (!this.isCurrent(generation) || unit.kind !== "media") return { accepted: false, shouldClose: false };
    this.queue.push({ unit, queuedAt });
    this.queueBytes += unit.bytes.byteLength;
    const oldest = this.queue.find(item => item.unit.kind === "media");
    if (this.queueBytes > 192 * 1024 || (oldest && queuedAt - oldest.queuedAt > 250)) {
      let latestKeyframe = -1;
      for (let index = 0; index < this.queue.length; index += 1) {
        if (this.queue[index].unit.kind === "media" && this.queue[index].unit.keyframe) latestKeyframe = index;
      }
      if (latestKeyframe >= 0) {
        const retainedInit = !this.initAppended ? this.queue.filter(item => item.unit.kind === "init") : [];
        const tail = this.queue.slice(latestKeyframe).filter(item => item.unit.kind === "media");
        this.droppedSegments += this.queue.filter(item => item.unit.kind === "media").length - tail.length;
        this.queue = [...retainedInit, ...tail];
        this.queueBytes = this.queue.reduce((sum, item) => sum + item.unit.bytes.byteLength, 0);
      }
    }
    return { accepted: true, shouldClose: this.queueBytes > 2 * 1024 * 1024 };
  }

  take(generation: number): RelayQueuedUnit | null {
    if (!this.isCurrent(generation)) return null;
    const item = this.queue.shift() || null;
    if (item) this.queueBytes -= item.unit.bytes.byteLength;
    return item;
  }

  markInitAppended(generation: number): boolean {
    if (!this.isCurrent(generation)) return false;
    this.initAppended = true;
    return true;
  }

  clear(generation: number): boolean {
    if (!this.isCurrent(generation)) return false;
    this.queue = [];
    this.queueBytes = 0;
    return true;
  }

  snapshot(generation: number, now: number): { queueBytes: number; queueAgeMs: number; droppedSegments: number } {
    if (!this.isCurrent(generation)) return { queueBytes: 0, queueAgeMs: 0, droppedSegments: 0 };
    const oldest = this.queue.find(item => item.unit.kind === "media");
    return {
      queueBytes: this.queueBytes,
      queueAgeMs: oldest ? Math.max(0, Math.round(now - oldest.queuedAt)) : 0,
      droppedSegments: this.droppedSegments,
    };
  }
}
