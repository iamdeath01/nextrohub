import { createHmac } from "node:crypto";
import type { Config } from "./config.js";

export interface IceServer { urls: string | string[]; username?: string; credential?: string; }

export async function iceServers(config: Config, identity: string, nowSeconds = Math.floor(Date.now() / 1000),
  fetcher: typeof fetch = fetch): Promise<IceServer[]> {
  const servers: IceServer[] = config.stunUrls.length ? [{ urls: config.stunUrls }] : [];
  if (config.turnUrls.length && process.env.NODE_ENV !== "production" &&
      process.env.TURN_TEST_USERNAME && process.env.TURN_TEST_CREDENTIAL) {
    servers.push({ urls: config.turnUrls, username: process.env.TURN_TEST_USERNAME,
      credential: process.env.TURN_TEST_CREDENTIAL });
  } else if (config.turnUrls.length && config.turnSharedSecret) {
    const username = `${nowSeconds + 3600}:${identity}`;
    const credential = createHmac("sha1", config.turnSharedSecret).update(username).digest("base64");
    servers.push({ urls: config.turnUrls, username, credential });
  }
  if (config.cloudflareTurnKeyId || config.cloudflareTurnToken) {
    if (!config.cloudflareTurnKeyId || !config.cloudflareTurnToken ||
        !/^[A-Za-z0-9_-]+$/.test(config.cloudflareTurnKeyId)) throw new Error("Cloudflare TURN configuration is incomplete");
    const response = await fetcher(`https://rtc.live.cloudflare.com/v1/turn/keys/${config.cloudflareTurnKeyId}/credentials/generate-ice-servers`, {
      method: "POST", headers: { Authorization: `Bearer ${config.cloudflareTurnToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: 7200 }), signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error(`Cloudflare TURN credentials unavailable (${response.status})`);
    const data: unknown = await response.json();
    const entries = (data as { iceServers?: unknown })?.iceServers;
    if (!Array.isArray(entries)) throw new Error("Cloudflare TURN returned invalid ICE servers");
    const valid = entries.filter((entry): entry is IceServer => Boolean(entry && typeof entry === "object" &&
      "urls" in entry && (typeof entry.urls === "string" || Array.isArray(entry.urls)) &&
      (!("username" in entry) || typeof entry.username === "string") &&
      (!("credential" in entry) || typeof entry.credential === "string")));
    if (!valid.some((entry) => String(entry.urls).includes("turn:"))) throw new Error("Cloudflare TURN returned no relay URLs");
    servers.push(...valid);
  }
  return servers;
}
