import assert from "node:assert/strict";
import test from "node:test";
import { checkoutWalletAction } from "./checkoutWalletAction.ts";
import { loadHostDashboardSections } from "./hostDashboard.ts";
import { beginHostSetupIntent, finishHostSetupAuth, markHostSetupAuthenticated } from "./hostSetupIntent.ts";

test("host dashboard keeps each successful section when another request fails", async () => {
  const result = await loadHostDashboardSections({
    machines: async () => [{ id: "pc-1" }],
    earnings: async () => { throw new Error("earnings unavailable"); },
    games: async () => { throw new Error("games unavailable"); },
    wallet: async () => ({ balanceCoinUnits: 500 }),
  });

  assert.deepEqual(result.machines, { status: "loaded", value: [{ id: "pc-1" }] });
  assert.deepEqual(result.wallet, { status: "loaded", value: { balanceCoinUnits: 500 } });
  assert.equal(result.earnings.status, "error");
  assert.equal(result.games.status, "error");
});

test("Add a gaming PC resumes after successful sign-in and cancels on dismissal", () => {
  const pending = beginHostSetupIntent(false);
  assert.deepEqual([pending.openSetup, pending.openAuth], [false, true]);
  assert.equal(finishHostSetupAuth(pending.intent).openSetup, false);

  const signedIn = markHostSetupAuthenticated(pending.intent);
  assert.equal(finishHostSetupAuth(signedIn).openSetup, true);

  const existingAccount = beginHostSetupIntent(true);
  assert.deepEqual([existingAccount.openSetup, existingAccount.openAuth], [true, false]);
});

test("paid checkout offers wallet recovery only after a confirmed quote", () => {
  const confirmed = { isFree: false, quoteConfirmed: true, walletLoading: false };
  assert.equal(checkoutWalletAction({ ...confirmed, balanceCoinUnits: null, requiredCoinUnits: 700 }), "retry");
  assert.equal(checkoutWalletAction({ ...confirmed, balanceCoinUnits: 200, requiredCoinUnits: 700 }), "open");
  assert.equal(checkoutWalletAction({ ...confirmed, balanceCoinUnits: 900, requiredCoinUnits: 700 }), null);
  assert.equal(checkoutWalletAction({ ...confirmed, quoteConfirmed: false, balanceCoinUnits: null, requiredCoinUnits: 700 }), null);
  assert.equal(checkoutWalletAction({ ...confirmed, walletLoading: true, balanceCoinUnits: null, requiredCoinUnits: 700 }), null);
  assert.equal(checkoutWalletAction({ ...confirmed, isFree: true, balanceCoinUnits: 0, requiredCoinUnits: 0 }), null);
});
