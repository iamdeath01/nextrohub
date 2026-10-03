import assert from "node:assert/strict";
import test from "node:test";
import { checkoutOptions } from "./checkoutOptions.ts";

test("personal play remains available without platform coin config", () => {
  assert.deepEqual(checkoutOptions(true, null), {
    paidPublic: false, showPlay: true, showCoins: false, primary: "play",
  });
});

test("paid public checkout fails closed until platform config loads", () => {
  assert.deepEqual(checkoutOptions(false, null), {
    paidPublic: true, showPlay: false, showCoins: false, primary: null,
  });
});

test("coins are the only paid action when fixed session pricing is enabled", () => {
  assert.deepEqual(checkoutOptions(false, { coinScale: 100, coinsEnabled: true, coinPricingMode: "fixed_per_session", sessionPriceCoinUnits: 500 }), {
    paidPublic: true, showPlay: false, showCoins: true, primary: "coins",
  });
});

test("paid play stays unavailable when coins are disabled", () => {
  assert.deepEqual(checkoutOptions(false, { coinScale: 100, coinsEnabled: false, coinPricingMode: "fixed_per_session", sessionPriceCoinUnits: 500 }), {
    paidPublic: true, showPlay: false, showCoins: false, primary: null,
  });
});

test("paid play fails closed until fixed session pricing is configured", () => {
  assert.deepEqual(checkoutOptions(false, { coinScale: 100, coinsEnabled: true }), {
    paidPublic: true, showPlay: false, showCoins: false, primary: null,
  });
  assert.deepEqual(checkoutOptions(false, { coinScale: 100, coinsEnabled: true, coinPricingMode: "fixed_per_session", sessionPriceCoinUnits: 0 }), {
    paidPublic: true, showPlay: false, showCoins: false, primary: null,
  });
});
