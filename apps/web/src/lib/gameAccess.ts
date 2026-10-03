import type { Game, Host } from "./api";

export function isPrivateGame(game: Game): boolean {
  return game.personalOnly === true && game.communityPublished !== true && game.sharedFree !== true;
}

export function isFreeSession(game: Game, host: Host): boolean {
  if (host.launchFree === true) return true;
  if (host.personalFree === true) return true;
  if (game.communityPublished === true) return false;
  return isPrivateGame(game) || game.sharedFree === true || game.isDemoFree === true;
}
