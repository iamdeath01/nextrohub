import assert from "node:assert/strict";
import test from "node:test";
import { buildServer, userPublic } from "../src/server.js";
import { configFromEnv } from "../src/config.js";

test("account display labels normalize only a leading legacy platform label", () => {
  const record = (name: string) => userPublic({ id: "test", name, email: "test@example.test", role: "user" });
  assert.equal(record("NextroHub").name, "P2Playr");
  assert.equal(record("NextroHub Founder").name, "P2Playr Founder");
  assert.equal(record("I play on NextroHub").name, "I play on NextroHub");
  assert.equal(record("NextroHubber").name, "NextroHubber");
});

test("API boots and anonymous auth state is explicit", async () => {
  const app = await buildServer(configFromEnv({ NODE_ENV: "test" }));
  try {
    const health = await app.inject({ method: "GET", url: "/health" });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true });
    assert.equal(health.headers["x-frame-options"], "DENY");
    assert.equal(health.headers["x-content-type-options"], "nosniff");
    assert.equal(health.headers["referrer-policy"], "strict-origin-when-cross-origin");
    assert.equal(health.headers["strict-transport-security"], undefined);
    const version = await app.inject({ method: "GET", url: "/version" });
    assert.equal(version.statusCode, 200);
    assert.deepEqual(version.json(), {
      service: "p2playr-api", version: "0.2.0",
      buildId: process.env.RENDER_GIT_COMMIT || process.env.P2PLAY_BUILD_ID || "unknown",
      protocolMajor: 1,
    });
    const me = await app.inject({ method: "GET", url: "/auth/me" });
    assert.equal(me.statusCode, 200);
    assert.deepEqual(me.json(), { user: null });
  } finally {
    await app.close();
  }
});

test("production responses add HSTS without broad subdomain scope", async () => {
  const app = await buildServer(configFromEnv({ NODE_ENV: "production" }));
  try {
    const health = await app.inject({ method: "GET", url: "/health" });
    assert.equal(health.headers["strict-transport-security"], "max-age=31536000");
    assert.ok(!health.headers["strict-transport-security"].includes("includeSubDomains"));
  } finally {
    await app.close();
  }
});

test("platform config reports fixed per-session coin pricing and ignores legacy free-play", async () => {
  const fetchConfig = async (env: NodeJS.ProcessEnv) => {
    const app = await buildServer(configFromEnv(env));
    try {
      const response = await app.inject({ method: "GET", url: "/platform/config" });
      assert.equal(response.statusCode, 200);
      return response.json();
    } finally { await app.close(); }
  };
  assert.deepEqual(await fetchConfig({ NODE_ENV: "production" }), {
    currency: "COIN", coinScale: 100, coinsEnabled: true, freePlayEnabled: false,
    coinPricingMode: "fixed_per_session", sessionPriceCoinUnits: 500, cashCheckoutEnabled: false,
    starterCoinUnits: 10000, starterInviteRequired: false, gameplayMode: "offline", sharedDesktop: true,
    independentDesktop: false, hostShareBasisPoints: 10000, platformFeeBasisPoints: 0
  });
  assert.deepEqual(await fetchConfig({ NODE_ENV: "production", RAZORPAY_KEY_ID: "rzp_test_not_live", RAZORPAY_KEY_SECRET: "test-secret" }), {
    currency: "COIN", coinScale: 100, coinsEnabled: true, freePlayEnabled: false,
    coinPricingMode: "fixed_per_session", sessionPriceCoinUnits: 500, cashCheckoutEnabled: false,
    starterCoinUnits: 10000, starterInviteRequired: false, gameplayMode: "offline", sharedDesktop: true,
    independentDesktop: false, hostShareBasisPoints: 10000, platformFeeBasisPoints: 0
  });
  const configured = await fetchConfig({ NODE_ENV: "production", RAZORPAY_KEY_ID: "rzp_live_testkey", RAZORPAY_KEY_SECRET: "configured-secret" });
  assert.deepEqual(configured, { currency: "COIN", coinScale: 100, coinsEnabled: true, freePlayEnabled: false,
    coinPricingMode: "fixed_per_session", sessionPriceCoinUnits: 500, cashCheckoutEnabled: false,
    starterCoinUnits: 10000, starterInviteRequired: false, gameplayMode: "offline", sharedDesktop: true,
    independentDesktop: false, hostShareBasisPoints: 10000, platformFeeBasisPoints: 0 });
  assert.ok(!JSON.stringify(configured).includes("configured-secret"));
  assert.deepEqual(await fetchConfig({ NODE_ENV: "test", MOCK_PAYMENTS: "true" }), {
    currency: "COIN", coinScale: 100, coinsEnabled: true, freePlayEnabled: false,
    coinPricingMode: "fixed_per_session", sessionPriceCoinUnits: 500, cashCheckoutEnabled: false,
    starterCoinUnits: 10000, starterInviteRequired: false, gameplayMode: "offline", sharedDesktop: true,
    independentDesktop: false, hostShareBasisPoints: 10000, platformFeeBasisPoints: 0
  });
  const legacyFreeOverride = await fetchConfig({ NODE_ENV: "production", FREE_PLAY_ENABLED: "true" });
  assert.equal(legacyFreeOverride.freePlayEnabled, false);
  assert.equal(legacyFreeOverride.sessionPriceCoinUnits, 500);
  assert.equal((await fetchConfig({ NODE_ENV: "production", COIN_SESSION_PRICE_UNITS: "700" })).sessionPriceCoinUnits, 700);
  assert.throws(() => configFromEnv({ NODE_ENV: "production", COIN_PRICING_MODE: "hourly" }), /must be fixed_per_session/);
  assert.throws(() => configFromEnv({ NODE_ENV: "production", COIN_SESSION_PRICE_UNITS: "0" }), /positive safe integer/);
});

test("legacy cash verification and mock checkout are rejected", async () => {
  const app = await buildServer(configFromEnv({ NODE_ENV: "test", MOCK_PAYMENTS: "true" }));
  try {
    const verify = await app.inject({ method: "POST", url: "/sessions/00000000-0000-4000-8000-000000000001/payment/verify",
      payload: { razorpay_order_id: "legacy", razorpay_payment_id: "legacy", razorpay_signature: "legacy" } });
    assert.equal(verify.statusCode, 409);
    assert.match(verify.json().error, /Cash checkout is disabled/);
    const mock = await app.inject({ method: "POST", url: "/sessions/00000000-0000-4000-8000-000000000001/payment/mock" });
    assert.equal(mock.statusCode, 409);
    assert.match(mock.json().error, /checkout are disabled/);
  } finally { await app.close(); }
});

test("static site serving stays inside its configured root", async () => {
  const previous = process.env.P2PLAY_SERVE_SITE;
  process.env.P2PLAY_SERVE_SITE = "true";
  const app = await buildServer(configFromEnv({ NODE_ENV: "test" }));
  try {
    const home = await app.inject({ method: "GET", url: "/" });
    assert.equal(home.statusCode, 200);
    for (const url of ["/host", "/host/", "/host?from=app", "/host/signin", "/host/signin/", "/host/signin?request=test"]) {
      const page = await app.inject({ method: "GET", url });
      assert.equal(page.statusCode, 200, `exported page is hidden by its nested directory: ${url}`);
      assert.match(page.headers["content-type"] ?? "", /text\/html/);
      assert.equal(page.headers["cache-control"], "no-store");
      assert.ok(page.body.includes("P2Playr"));
    }
    for (const url of [
      "/..%2f..%2fapi%2fpackage.json",
      "/%2e%2e/%2e%2e/api/package.json",
      "/%252e%252e/%252e%252e/api/package.json"
    ]) {
      const response = await app.inject({ method: "GET", url });
      assert.notEqual(response.statusCode, 200, `unexpected successful static response for ${url}`);
      assert.ok(!response.body.includes("@p2play/api"), `API manifest leaked for ${url}`);
    }
  } finally {
    await app.close();
    if (previous === undefined) delete process.env.P2PLAY_SERVE_SITE;
    else process.env.P2PLAY_SERVE_SITE = previous;
  }
});
