import assert from "node:assert/strict";
import test from "node:test";
import { coinPricePerHour, prepaidAmountPaise, pricePerHourPaise, splitCoinCharge, usageChargeCoinUnits, usageChargePaise, settleUsagePaise } from "../src/pricing.js";

test("demand pricing increases by 5% per recent reservation and caps at 20%", () => {
  assert.equal(pricePerHourPaise(2500, 0), 2500);
  assert.equal(pricePerHourPaise(2500, 1), 2625);
  assert.equal(pricePerHourPaise(2500, 4), 3000);
  assert.equal(pricePerHourPaise(2500, 100), 3000);
});

test("prepay caps a session and manual end bills exact used seconds", () => {
  const prepay = prepaidAmountPaise(2500, 60);
  assert.equal(prepay, 2500);
  assert.equal(usageChargePaise(2500, 37 * 60, prepay), 1542);
  assert.equal(usageChargePaise(2500, 2 * 3600, prepay), prepay);
  assert.equal(usageChargePaise(2500, 0, prepay), 0);
});

test("reservation durations are limited to published checkout options", () => {
  assert.equal(prepaidAmountPaise(2500, 15), 625);
  assert.throws(() => prepaidAmountPaise(2500, 61));
});

test("provider minimums favor player for very short play or tiny remainder", () => {
  assert.deepEqual(settleUsagePaise(2500, 1, 2500, false), { charge: 0, refund: 2500 });
  assert.deepEqual(settleUsagePaise(2500, 3599, 2500, false), { charge: 2400, refund: 100 });
  assert.deepEqual(settleUsagePaise(2500, 2000, 2500, true), { charge: 0, refund: 2500 });
});

test("coin demand surcharge compares recent paid bookings with ready supplier capacity", () => {
  assert.deepEqual(coinPricePerHour(2500, 0, 0, 1), {
    rateCoinUnitsPerHour: 2500, baseRateCoinUnitsPerHour: 2500,
    gameValueMultiplierBps: 10000, demandMultiplierBps: 10000, demandReservations15m: 0
  });
  assert.equal(coinPricePerHour(2500, 0, 1, 1).demandMultiplierBps, 10000,
    "demand equal to supplier capacity adds no surcharge");
  assert.equal(coinPricePerHour(2500, 0, 2, 1).rateCoinUnitsPerHour, 2625);
  assert.equal(coinPricePerHour(2500, 0, 3, 2).demandMultiplierBps, 10500,
    "demand at 1.5 times capacity enters the first surcharge step");
  assert.equal(coinPricePerHour(2500, 0, 5, 2).rateCoinUnitsPerHour, 2750);
  assert.equal(coinPricePerHour(2500, 0, 99, 1).rateCoinUnitsPerHour, 3000);
  const combined = coinPricePerHour(2000, 25_000, 2, 1);
  assert.equal(combined.gameValueMultiplierBps, 11_000);
  assert.equal(combined.demandMultiplierBps, 10_500);
  assert.equal(combined.demandReservations15m, 2, "the response retains the raw historical demand count");
  assert.equal(combined.rateCoinUnitsPerHour, 2310);
  assert.equal(coinPricePerHour(2500, null, 0, 1).rateCoinUnitsPerHour, 2500);
  assert.throws(() => coinPricePerHour(2500, null, 0, -1));
  assert.throws(() => coinPricePerHour(999, null, 0, 1));
});

test("coin settlement uses exact integer centicoins and returns rounding remainder to treasury", () => {
  assert.equal(usageChargeCoinUnits(2500, 30, 625), 21);
  assert.deepEqual(splitCoinCharge(21), { hostCoinUnits: 18, treasuryFeeCoinUnits: 3 });
  assert.deepEqual(splitCoinCharge(101), { hostCoinUnits: 90, treasuryFeeCoinUnits: 11 });
  assert.deepEqual(splitCoinCharge(0), { hostCoinUnits: 0, treasuryFeeCoinUnits: 0 });
});
