import assert from "node:assert/strict";
import test from "node:test";
import { reservationBlock, type ReservationCandidate } from "../src/reservations.js";

const now = 1_800_000_000_000;
function candidate(patch: Partial<ReservationCandidate> = {}): ReservationCandidate {
  return { ownerId: "host", rightsStatus: "cleared", installationEnabled: true,
    hostingEnabled: true, lastSeen: new Date(now - 1000), occupied: false,
    gameplayMode: "offline", libraryHidden: false, ...patch };
}

test("only online cleared unoccupied installations can be reserved", () => {
  assert.equal(reservationBlock(candidate(), "player", now), null);
  assert.match(reservationBlock(candidate({ rightsStatus: "pending" }), "player", now)!, /cleared/);
  assert.match(reservationBlock(candidate({ installationEnabled: false }), "player", now)!, /available/);
  assert.match(reservationBlock(candidate({ lastSeen: new Date(now - 31_000) }), "player", now)!, /available/);
  assert.match(reservationBlock(candidate({ occupied: true }), "player", now)!, /already in use/);
  assert.match(reservationBlock(candidate(), "host", now)!, /own machine/);
});

test("personal game can run only for its owner on their own PC", () => {
  const own = candidate({ ownerId: "owner", gameOwnerId: "owner", personalOnly: true,
    machinePersonalOnly: true, rightsStatus: "pending" });
  assert.equal(reservationBlock(own, "owner", now), null);
  assert.match(reservationBlock(own, "other", now)!, /access denied/);
  assert.match(reservationBlock({ ...own, ownerId: "other" }, "owner", now)!, /access denied/);
  assert.match(reservationBlock(candidate({ machinePersonalOnly: true }), "player", now)!, /reserved for personal/);
});

test("owner-shared free game can run for another account only on its owner's PC", () => {
  const shared = candidate({ ownerId: "owner", gameOwnerId: "owner", personalOnly: true,
    sharedFree: true, machinePersonalOnly: true, rightsStatus: "pending" });
  assert.match(reservationBlock(shared, "other", now)!, /cleared/);
  assert.equal(reservationBlock({ ...shared, rightsStatus: "cleared" }, "other", now), null);
  assert.equal(reservationBlock(shared, "owner", now), null);
  assert.match(reservationBlock({ ...shared, ownerId: "different-host" }, "other", now)!, /access denied/);
  assert.match(reservationBlock({ ...shared, rightsStatus: "cleared", occupied: true }, "other", now)!, /already in use/);
});

test("a published offline personal title allows a nonowner only on its creator-owned PC", () => {
  const published = candidate({ ownerId: "owner", gameOwnerId: "owner", personalOnly: true,
    communityPublished: true, machinePersonalOnly: true, rightsStatus: "pending" });
  assert.equal(reservationBlock(published, "player", now), null);
  assert.equal(reservationBlock({ ...published, ownerId: "owner" }, "owner", now), null);
  assert.match(reservationBlock({ ...published, ownerId: "other-host" }, "player", now)!, /access denied/);
  assert.equal(reservationBlock({ ...published, machinePersonalOnly: false }, "player", now), null,
    "community approval is per title and does not depend on the machine privacy setting");
  assert.match(reservationBlock({ ...published, rightsStatus: "revoked" }, "player", now)!, /not available/);
  assert.match(reservationBlock({ ...published, rightsStatus: "blocked" }, "player", now)!, /not available/);
  assert.match(reservationBlock({ ...published, gameplayMode: "online" }, "player", now)!, /offline play/);
});

test("unknown, online, and hidden titles cannot be reserved", () => {
  assert.match(reservationBlock(candidate({ gameplayMode: "unknown" }), "player", now)!, /offline play/);
  assert.match(reservationBlock(candidate({ gameplayMode: "online" }), "player", now)!, /offline play/);
  assert.match(reservationBlock(candidate({ libraryHidden: true }), "player", now)!, /hidden/);
});
