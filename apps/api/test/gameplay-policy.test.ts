import assert from "node:assert/strict";
import test from "node:test";
import { classifyGameplayMode, isOfflineGame } from "../src/gameplay-policy.js";

test("known offline aliases normalize punctuation, trademarks, and whitespace", () => {
  for (const title of ["RE9", "Resident Evil: Requiem", "Resident Evil 9 - Requiem", "A Plague Tale: Requiem",
    "PRAGMATA", "The Sims 4", "The Sims™ 4", "The Sims™4"]) {
    assert.equal(classifyGameplayMode(title), "offline", title);
  }
});

test("unrecognized titles stay unknown until the owner confirms offline play", () => {
  assert.equal(classifyGameplayMode("A Newly Added Game"), "unknown");
  assert.equal(isOfflineGame(classifyGameplayMode("A Newly Added Game")), false);
  assert.equal(classifyGameplayMode("A Newly Added Game", true), "offline");
  assert.equal(classifyGameplayMode("A Newly Added Game", false), "unknown");
});

test("known online titles cannot be overridden by offline confirmation", () => {
  assert.equal(classifyGameplayMode("Warframe", true), "online");
  assert.equal(classifyGameplayMode(" VALORANT ", true), "online");
});
