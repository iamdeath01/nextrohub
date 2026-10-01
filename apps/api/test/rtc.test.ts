import assert from "node:assert/strict";
import test from "node:test";
import { configFromEnv } from "../src/config.js";
import { iceServers } from "../src/rtc.js";

test("Cloudflare relay key stays server side and temporary credentials reach peers", async () => {
  const config = configFromEnv({ STUN_URLS: "", CLOUDFLARE_TURN_KEY_ID: "key_123",
    CLOUDFLARE_TURN_API_TOKEN: "private-token" });
  let called = false;
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    called = true;
    assert.match(String(url), /keys\/key_123\/credentials\/generate-ice-servers$/);
    assert.equal(init?.method, "POST");
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer private-token");
    assert.deepEqual(JSON.parse(String(init?.body)), { ttl: 7200 });
    return new Response(JSON.stringify({ iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] },
      { urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "short-user", credential: "short-pass" }] }),
      { status: 201, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const servers = await iceServers(config, "player", 1_800_000_000, fakeFetch);
  assert.equal(called, true);
  assert.equal(servers.length, 3);
  assert.equal(servers[2].credential, "short-pass");
  assert.ok(!JSON.stringify(servers).includes("private-token"));
});
