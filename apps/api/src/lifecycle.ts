export type SessionStatus =
  | "reserved"
  | "payment_confirmed"
  | "host_connected"
  | "game_launched"
  | "player_connected"
  | "active"
  | "ended"
  | "usage_finalized"
  | "settled"
  | "failed";

const progress: SessionStatus[] = [
  "reserved", "payment_confirmed", "host_connected", "game_launched", "player_connected", "active"
];

export function canAdvance(current: SessionStatus, next: SessionStatus): boolean {
  const index = progress.indexOf(current);
  return index >= 0 && progress[index + 1] === next;
}

export function isStaleProgress(current: SessionStatus, next: SessionStatus): boolean {
  const currentIndex = progress.indexOf(current);
  const nextIndex = progress.indexOf(next);
  return currentIndex >= 0 && nextIndex >= 0 && nextIndex <= currentIndex;
}

export function isTerminal(status: SessionStatus): boolean {
  return ["ended", "usage_finalized", "settled", "failed"].includes(status);
}

export function isHostFault(reason: string): boolean {
  return ["host_fault", "host_stop", "host_disconnected", "startup_timeout", "connection_failed"].includes(reason);
}
