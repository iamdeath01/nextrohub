export function sessionEndMessage(reason: unknown): string {
  switch (typeof reason === "string" ? reason.toLowerCase() : "") {
    case "time_limit": return "Your reserved play time is complete.";
    case "completed": return "The game session completed.";
    case "host_stop": return "The host stopped hosting this session.";
    case "host_fault":
    case "host_disconnected":
    case "startup_timeout":
    case "connection_failed": return "The host could not complete this session.";
    case "player_end": return "The player ended this session.";
    default: return "This session has ended.";
  }
}
