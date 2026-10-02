const PAIRING_CODE = /^[A-Za-z0-9_-]{43}$/;

export type HostPairingLink = { pairingUrl: string; code: string };
export type HostPairingUiState = { expired: boolean; canOpenHost: boolean };

export function parseHostPairingUrl(value: string): HostPairingLink | null {
  try {
    const url = new URL(value);
    const codes = url.searchParams.getAll("code");
    if (url.protocol !== "p2playr:" || url.hostname !== "pair" || url.pathname !== "" ||
        url.username || url.password || url.port || url.hash || codes.length !== 1 ||
        [...url.searchParams.keys()].some(key => key !== "code") || !PAIRING_CODE.test(codes[0])) return null;
    return { pairingUrl: url.toString(), code: codes[0] };
  } catch {
    return null;
  }
}

export function pairingExpiryDescription(expiresAt: string, now = Date.now()) {
  const expires = new Date(expiresAt);
  if (!Number.isFinite(expires.getTime())) return "Pairing expiry could not be confirmed. Create a new code.";
  const time = expires.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
  return expires.getTime() <= now
    ? `This one-time pairing code expired at ${time}. Create a new code.`
    : `This one-time code expires at ${time} and can be used once.`;
}

export function hostPairingUiState(expiresAt: string, now = Date.now()): HostPairingUiState {
  const expires = Date.parse(expiresAt);
  const expired = !Number.isFinite(expires) || expires <= now;
  return { expired, canOpenHost: !expired };
}
