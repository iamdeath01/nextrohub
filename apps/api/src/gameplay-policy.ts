export type GameplayMode = "unknown" | "offline" | "online";

function normalizeTitle(title: string): string {
  return title.replace(/™/g, "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

const KNOWN_OFFLINE_TITLES = new Set([
  "re9",
  "residentevilrequiem",
  "residentevil9requiem",
  "aplaguetalerequiem",
  "pragmata",
  "sims4",
  "thesims4"
]);

const KNOWN_ONLINE_TITLES = new Set(["warframe", "valorant"]);

export function classifyGameplayMode(title: string, offlinePlayable = false): GameplayMode {
  const normalized = normalizeTitle(title);
  if (KNOWN_ONLINE_TITLES.has(normalized)) return "online";
  if (KNOWN_OFFLINE_TITLES.has(normalized) || offlinePlayable) return "offline";
  return "unknown";
}

export function isOfflineGame(mode: unknown): mode is "offline" {
  return mode === "offline";
}

export function offlinePlayableError(): string {
  return "Confirm that this game supports offline play before adding it to your playable library.";
}

export function onlineOnlyError(): string {
  return "This online-only title cannot be marked for offline play.";
}
