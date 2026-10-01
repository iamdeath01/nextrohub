export type PlayMode = "phone" | "pc";
export const PLAY_MODE_KEY = "p2playr-play-mode";

export function loadPlayMode(storage: Pick<Storage, "getItem">, coarsePointer: boolean): PlayMode {
  try {
    const saved = storage.getItem(PLAY_MODE_KEY);
    if (saved === "phone" || saved === "pc") return saved;
  } catch { /* Storage may be unavailable in strict privacy modes. */ }
  return coarsePointer ? "phone" : "pc";
}

export function savePlayMode(storage: Pick<Storage, "setItem">, mode: PlayMode) {
  try { storage.setItem(PLAY_MODE_KEY, mode); return true; }
  catch { return false; }
}
