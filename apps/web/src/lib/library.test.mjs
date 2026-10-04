import assert from "node:assert/strict";
import test from "node:test";
import { mergeLibraryGames, selectLibraryViews } from "./library.ts";

const game = (id, title, overrides = {}) => ({
  id,
  title,
  gameplayMode: "offline",
  libraryHidden: false,
  ...overrides,
});

test("signed-out library never includes personal games", () => {
  const publicGames = [game("public", "Public game")];
  const personalGames = [game("private", "Private game", { personalOnly: true })];

  const merged = mergeLibraryGames(publicGames, personalGames, false);
  assert.deepEqual(merged.map(item => item.id), ["public"]);
  assert.equal(merged[0].accountOwned, false);
});

test("community games stay visible to every account and private games are account scoped", () => {
  const publicGames = [game("public-a", "Public Alpha"), game("public-b", "Public Beta")];
  const personalGames = [game("private", "Private Gamma", { personalOnly: true })];

  const signedOut = mergeLibraryGames(publicGames, personalGames, false);
  const signedIn = mergeLibraryGames(publicGames, personalGames, true);
  assert.deepEqual(signedOut.map(item => item.id), ["public-a", "public-b"]);
  assert.deepEqual(signedIn.map(item => item.id), ["public-a", "public-b", "private"]);
  assert.equal(signedIn.find(item => item.id === "private").accountOwned, true);
  assert.equal(signedIn.find(item => item.id === "public-a").accountOwned, false);
});

test("owned community games are marked without replacing shared listing details", () => {
  const publicGames = [game("shared", "Community title", { availableHosts: 4, sessionPriceCoinUnits: 500 }), game("public", "Other public title")];
  const personalGames = [game("shared", "Account copy", { personalOnly: true, availableHosts: 1, sessionPriceCoinUnits: 0 })];

  const merged = mergeLibraryGames(publicGames, personalGames, true);
  assert.deepEqual(merged.map(item => item.title), ["Community title", "Other public title"]);
  assert.equal(merged[0].accountOwned, true);
  assert.equal(merged[0].availableHosts, 4);
  assert.equal(merged[0].sessionPriceCoinUnits, 500);
});

test("online, unknown, and hidden games are excluded", () => {
  const publicGames = [
    game("offline", "Offline"),
    game("online", "Online", { gameplayMode: "online" }),
    game("unknown", "Unknown", { gameplayMode: "unknown" }),
    game("hidden", "Hidden", { libraryHidden: true }),
  ];
  const personalGames = [
    game("private-offline", "Private offline", { personalOnly: true }),
    game("private-online", "Private online", { gameplayMode: "online", personalOnly: true }),
    game("private-hidden", "Private hidden", { libraryHidden: true, personalOnly: true }),
  ];

  assert.deepEqual(mergeLibraryGames(publicGames, personalGames, true).map(item => item.id), ["offline", "private-offline"]);
});

test("published personal games cannot resurrect an offline community listing", () => {
  const personalGames = [game("old", "Old listing", { personalOnly: true, communityPublished: true, availableHosts: 2 })];
  const views = selectLibraryViews([], personalGames, true);
  assert.deepEqual(views.communityGames, []);
  assert.deepEqual(views.accountGames.map(item => item.id), ["old"]);
  assert.deepEqual(selectLibraryViews([], personalGames, false).accountGames, []);
});

test("only currently ready public games appear to all accounts and in quick play", () => {
  const publicGames = [game("stale", "Offline", { availableHosts: 0 }), game("ready", "Dynamic host title", { availableHosts: 1 })];
  const personalGames = [game("ready", "Account copy", { availableHosts: 0 }), game("private", "Private", { availableHosts: 1 })];
  for (const signedIn of [false, true]) {
    const views = selectLibraryViews(publicGames, personalGames, signedIn);
    assert.deepEqual(views.communityGames.map(item => item.id), ["ready"]);
    assert.equal(views.communityGames[0].availableHosts, 1);
    assert.equal(views.communityGames[0].accountOwned, signedIn);
    assert.deepEqual(views.accountGames.map(item => item.id), signedIn ? ["private"] : []);
  }
  assert.deepEqual(selectLibraryViews([], personalGames, true).communityGames, []);
});
