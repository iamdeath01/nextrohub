export function elapsedSessionSeconds(serverStartedAt: string | null | undefined, nowMs: number, serverEndedAt?: string | null): number | null {
  if (!serverStartedAt) return null;
  const start = Date.parse(serverStartedAt);
  if (!Number.isFinite(start)) return null;
  const end = serverEndedAt ? Date.parse(serverEndedAt) : nowMs;
  const effectiveNow = Number.isFinite(end) ? Math.min(nowMs, end) : nowMs;
  return Math.max(0, Math.floor((effectiveNow - start) / 1000));
}
