import assert from "node:assert/strict";
import test from "node:test";
import { COIN_DISPLAY_SCALE, paiseToCoinUnits, validCoinUnits } from "../src/coins.js";

test("locked paise quotes map exactly to integer centicoins", () => {
  assert.equal(COIN_DISPLAY_SCALE, 100);
  assert.equal(paiseToCoinUnits(625), 625);
  assert.equal(paiseToCoinUnits(1), 1);
  assert.equal(paiseToCoinUnits(0), 0);
  assert.throws(() => paiseToCoinUnits(-1));
  assert.throws(() => paiseToCoinUnits(1.5));
});

test("coin amounts are positive bounded safe integers", () => {
  assert.equal(validCoinUnits(1), true);
  assert.equal(validCoinUnits(1_000_000_000), true);
  assert.equal(validCoinUnits(0), false);
  assert.equal(validCoinUnits(-1), false);
  assert.equal(validCoinUnits(1.25), false);
  assert.equal(validCoinUnits(Number.MAX_SAFE_INTEGER + 1), false);
});
