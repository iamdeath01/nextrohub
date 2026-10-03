import assert from "node:assert/strict";
import test from "node:test";
import { mergeLibraryGames } from "./library.ts";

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

  assert.deepEqual(mergeLibraryGames(publicGames, personalGames, false), publicGames);
});

test("signed-in library combines public and personal games without search filtering", () => {
  const publicGames = [game("public-a", "Public Alpha"), game("public-b", "Public Beta")];
  const personalGames = [game("private", "Private Gamma", { personalOnly: true })];

  assert.deepEqual(
    mergeLibraryGames(publicGames, personalGames, true).map(item => item.title),
    ["Public Alpha", "Public Beta", "Private Gamma"],
  );
});

test("personal game values replace duplicate public entries", () => {
  const publicGames = [game("shared", "Public title"), game("public", "Other public title")];
  const personalGames = [game("shared", "Personal latest title", { personalOnly: true })];

  const merged = mergeLibraryGames(publicGames, personalGames, true);
  assert.deepEqual(merged.map(item => item.title), ["Personal latest title", "Other public title"]);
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
