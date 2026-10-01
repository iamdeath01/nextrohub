import assert from "node:assert/strict";
import test from "node:test";
import { checkoutOptions } from "./checkoutOptions.ts";

test("free demo and private play remain available without platform payment config", () => {
  assert.deepEqual(checkoutOptions(false, true, null), {
    paidPublic: false, showPlay: true, showCash: false, showCoins: false, primary: "play",
  });
  assert.deepEqual(checkoutOptions(true, false, null), {
    paidPublic: false, showPlay: true, showCash: false, showCoins: false, primary: "play",
  });
});

test("paid public checkout fails closed until platform config loads", () => {
  assert.deepEqual(checkoutOptions(false, false, null), {
    paidPublic: true, showPlay: false, showCash: false, showCoins: false, primary: null,
  });
});

test("coins become the primary paid action when cash checkout is disabled", () => {
  assert.deepEqual(checkoutOptions(false, false, { coinScale: 100, coinsEnabled: true, cashCheckoutEnabled: false }), {
    paidPublic: true, showPlay: false, showCash: false, showCoins: true, primary: "coins",
  });
});

test("cash is offered only when enabled and becomes primary when available", () => {
  assert.deepEqual(checkoutOptions(false, false, { coinScale: 100, coinsEnabled: true, cashCheckoutEnabled: true }), {
    paidPublic: true, showPlay: false, showCash: true, showCoins: true, primary: "cash",
  });
  assert.equal(checkoutOptions(false, false, { coinScale: 100, coinsEnabled: false, cashCheckoutEnabled: false }).primary, null);
});
