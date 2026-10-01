export function elapsedSessionSeconds(serverStartedAt: string | null | undefined, nowMs: number): number | null {
  if (!serverStartedAt) return null;
  const start = Date.parse(serverStartedAt);
  if (!Number.isFinite(start)) return null;
  return Math.max(0, Math.floor((nowMs - start) / 1000));
}
