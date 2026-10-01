import assert from "node:assert/strict";
import test from "node:test";
import { prepaidAmountPaise, pricePerHourPaise, usageChargePaise, settleUsagePaise } from "../src/pricing.js";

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
