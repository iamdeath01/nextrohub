import type { Game } from "./api";

export type LibraryGame = Game & { accountOwned: boolean };

function isVisibleOfflineGame(game: Game) {
  return game.gameplayMode === "offline" && game.libraryHidden !== true;
}

export function mergeLibraryGames(publicGames: Game[], personalGames: Game[], isSignedIn: boolean): LibraryGame[] {
  const gamesById = new Map<string, LibraryGame>();

  for (const game of publicGames) {
    if (isVisibleOfflineGame(game)) gamesById.set(game.id, { ...game, accountOwned: false });
  }

  if (isSignedIn) {
    for (const game of personalGames) {
      if (!isVisibleOfflineGame(game)) continue;

      const communityListing = gamesById.get(game.id);
      if (communityListing) {
        // Keep the public listing's shared availability and price while showing
        // that this title also belongs to the signed-in account.
        gamesById.set(game.id, { ...communityListing, accountOwned: true });
      } else {
        gamesById.set(game.id, { ...game, accountOwned: true });
      }
    }
  }

  return [...gamesById.values()];
}
