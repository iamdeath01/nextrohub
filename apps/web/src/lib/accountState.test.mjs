import assert from "node:assert/strict";
import test from "node:test";
import { RevisionGate } from "./revisionGate.ts";
import { loadPlayMode, PLAY_MODE_KEY, savePlayMode } from "./playModePreference.ts";

test("a delayed auth response cannot overwrite a newer account state", async () => {
  const gate = new RevisionGate();
  const revision = gate.capture();
  let resolveRead;
  const delayedRead = new Promise(resolve => { resolveRead = resolve; });
  gate.invalidate(); // Login, logout, or an account change happened while the read was pending.
  resolveRead({ id: "previous-account" });
  const response = await delayedRead;
  let visibleUser = null;
  if (gate.isCurrent(revision)) visibleUser = response;
  assert.equal(visibleUser, null);
  assert.equal(gate.isCurrent(gate.capture()), true);
});

test("phone and PC choice persists and falls back safely", () => {
  const values = new Map([[PLAY_MODE_KEY, "pc"]]);
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  assert.equal(loadPlayMode(storage, true), "pc");
  assert.equal(savePlayMode(storage, "phone"), true);
  assert.equal(loadPlayMode(storage, false), "phone");
  assert.equal(loadPlayMode({ getItem: () => "unknown" }, true), "phone");
  assert.equal(loadPlayMode({ getItem: () => { throw new Error("storage disabled"); } }, false), "pc");
  assert.equal(savePlayMode({ setItem: () => { throw new Error("storage disabled"); } }, "phone"), false);
});
