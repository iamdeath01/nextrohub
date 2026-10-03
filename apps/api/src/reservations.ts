export interface ReservationCandidate {
  rightsStatus: string;
  installationEnabled: boolean;
  hostingEnabled: boolean;
  lastSeen: Date | null;
  occupied: boolean;
  ownerId: string;
  gameOwnerId?: string | null;
  personalOnly?: boolean;
  sharedFree?: boolean;
  machinePersonalOnly?: boolean;
  gameplayMode?: string;
  libraryHidden?: boolean;
  communityPublished?: boolean;
}

export function reservationBlock(candidate: ReservationCandidate, playerId: string, now = Date.now()): string | null {
  if (candidate.gameplayMode !== "offline") return "This title is not confirmed for offline play";
  if (candidate.libraryHidden) return "This title is hidden from its owner's library";
  if (candidate.personalOnly) {
    if (candidate.gameOwnerId !== candidate.ownerId)
      return "Personal game access denied";
    if (candidate.ownerId !== playerId && candidate.communityPublished &&
        (candidate.rightsStatus === "revoked" || candidate.rightsStatus === "blocked" || !candidate.machinePersonalOnly))
      return "This community title is not available";
    if (candidate.ownerId !== playerId && !candidate.communityPublished && !candidate.sharedFree)
      return "Personal game access denied";
    if (candidate.sharedFree && !candidate.communityPublished && candidate.ownerId !== playerId && candidate.rightsStatus !== "cleared")
      return "This title is not cleared for public play";
  } else {
    if (candidate.ownerId === playerId) return "You cannot rent your own machine";
    if (candidate.machinePersonalOnly) return "This PC is reserved for personal play";
    if (candidate.rightsStatus !== "cleared") return "This title is not cleared for public play";
  }
  if (!candidate.installationEnabled || !candidate.hostingEnabled || !candidate.lastSeen ||
      now - candidate.lastSeen.getTime() > 30_000) return "Host is not available now";
  if (candidate.occupied) return "Host is already in use";
  return null;
}
