import type { Game } from "./api";

function isVisibleOfflineGame(game: Game) {
  return game.gameplayMode === "offline" && game.libraryHidden !== true;
}

export function mergeLibraryGames(publicGames: Game[], personalGames: Game[], isSignedIn: boolean): Game[] {
  const gamesById = new Map<string, Game>();

  for (const game of publicGames) {
    if (isVisibleOfflineGame(game)) gamesById.set(game.id, game);
  }

  if (isSignedIn) {
    for (const game of personalGames) {
      if (isVisibleOfflineGame(game)) gamesById.set(game.id, game);
    }
  }

  return [...gamesById.values()];
}
