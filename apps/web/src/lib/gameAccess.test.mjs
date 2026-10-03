import assert from "node:assert/strict";
import test from "node:test";
import { isFreeSession, isPrivateGame } from "./gameAccess.ts";

const game = overrides => ({
  id: "game",
  title: "Game",
  gameplayMode: "offline",
  fromPriceCoinUnits: 100,
  availableHosts: 1,
  activePlayers: 0,
  surgeCoinUnits: 0,
  isDemoFree: false,
  personalOnly: false,
  sharedFree: false,
  communityPublished: false,
  ...overrides,
});

const host = overrides => ({
  machineId: "machine",
  installationId: "installation",
  name: "PC",
  gpu: "GPU",
  rateCoinUnitsPerHour: 100,
  baseRateCoinUnitsPerHour: 100,
  potentialHostEarningsCoinUnitsPerHour: 50,
  activePlayers: 0,
  personalFree: false,
  ...overrides,
});

test("community publication makes a personal title public and coin-priced to nonowners", () => {
  const published = game({ personalOnly: true, communityPublished: true, isDemoFree: true });
  assert.equal(isPrivateGame(published), false);
  assert.equal(isFreeSession(published, host()), false);
});

test("owner can play a community-published game for free", () => {
  assert.equal(isFreeSession(game({ communityPublished: true }), host({ personalFree: true })), true);
});

test("launch-free community hosts are free for any player", () => {
  assert.equal(isFreeSession(game({ communityPublished: true }), host({ launchFree: true })), true);
});

test("legacy private, shared-free, and demo-free sessions remain free", () => {
  assert.equal(isPrivateGame(game({ personalOnly: true })), true);
  assert.equal(isFreeSession(game({ personalOnly: true }), host()), true);
  assert.equal(isFreeSession(game({ sharedFree: true }), host()), true);
  assert.equal(isFreeSession(game({ isDemoFree: true }), host()), true);
});

test("community publication takes precedence over old demo-free metadata", () => {
  assert.equal(isFreeSession(game({ communityPublished: true, isDemoFree: true }), host()), false);
});

test("community publication takes precedence over legacy free sharing for nonowners", () => {
  const published = game({ communityPublished: true, sharedFree: true, personalOnly: true, isDemoFree: true });
  assert.equal(isPrivateGame(published), false);
  assert.equal(isFreeSession(published, host()), false);
  assert.equal(isFreeSession(published, host({ personalFree: true })), true);
});
