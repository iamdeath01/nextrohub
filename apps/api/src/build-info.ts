export const API_VERSION = "0.2.0";
export const PROTOCOL_MAJOR = 1;

export function apiBuildId(env: NodeJS.ProcessEnv = process.env): string {
  return env.RENDER_GIT_COMMIT || env.P2PLAY_BUILD_ID || "unknown";
}

export function protocolMismatchMessage(hostMajor: number): string {
  return `Host protocol ${hostMajor} is incompatible with API protocol ${PROTOCOL_MAJOR}. Update P2PlayrHost and try again.`;
}

export function isCompatibleProtocolMajor(hostMajor: number | null | undefined): boolean {
  return hostMajor === null || hostMajor === undefined || hostMajor === PROTOCOL_MAJOR;
}
