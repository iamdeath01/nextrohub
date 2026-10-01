import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { isCapturedPayment, paymentConfirmationDecision } from "../src/payments.js";
import { validHmac } from "../src/security.js";

test("captured payment must match order, amount and INR", () => {
  const payment = { id: "pay_1", order_id: "order_1", amount: 2500, currency: "INR", status: "captured" };
  assert.equal(isCapturedPayment(payment, "order_1", 2500), true);
  assert.equal(isCapturedPayment(payment, "order_2", 2500), false);
  assert.equal(isCapturedPayment(payment, "order_1", 3000), false);
  assert.equal(isCapturedPayment({ ...payment, status: "authorized" }, "order_1", 2500), false);
});

test("payment confirmation is idempotent for the same payment only", () => {
  assert.equal(paymentConfirmationDecision(null, "pay_1", "reserved", false), "confirm");
  assert.equal(paymentConfirmationDecision("pay_1", "pay_1", "payment_confirmed", false), "replay");
  assert.equal(paymentConfirmationDecision("pay_1", "pay_2", "payment_confirmed", false), "conflict");
  assert.equal(paymentConfirmationDecision(null, "pay_1", "reserved", true), "expired");
});

test("webhook HMAC rejects altered payload", () => {
  const body = Buffer.from('{"event":"payment.captured"}');
  const signature = createHmac("sha256", "secret").update(body).digest("hex");
  assert.equal(validHmac(body, signature, "secret"), true);
  assert.equal(validHmac(Buffer.from('{"event":"payment.failed"}'), signature, "secret"), false);
});
