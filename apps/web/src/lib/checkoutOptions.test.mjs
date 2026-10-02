import assert from "node:assert/strict";
import test from "node:test";
import { checkoutOptions } from "./checkoutOptions.ts";

test("free and private play remain available without platform coin config", () => {
  assert.deepEqual(checkoutOptions(false, true, null), {
    paidPublic: false, showPlay: true, showCoins: false, primary: "play",
  });
  assert.deepEqual(checkoutOptions(true, false, null), {
    paidPublic: false, showPlay: true, showCoins: false, primary: "play",
  });
});

test("paid public checkout fails closed until platform config loads", () => {
  assert.deepEqual(checkoutOptions(false, false, null), {
    paidPublic: true, showPlay: false, showCoins: false, primary: null,
  });
});

test("coins are the only paid action when enabled", () => {
  assert.deepEqual(checkoutOptions(false, false, { coinScale: 100, coinsEnabled: true }), {
    paidPublic: true, showPlay: false, showCoins: true, primary: "coins",
  });
});

test("paid play stays unavailable when coins are disabled", () => {
  assert.deepEqual(checkoutOptions(false, false, { coinScale: 100, coinsEnabled: false }), {
    paidPublic: true, showPlay: false, showCoins: false, primary: null,
  });
});
