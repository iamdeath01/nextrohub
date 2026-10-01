import { notFound } from "next/navigation";
import { PlayerViewportLab } from "@/components/PlayerViewportLab";

export const metadata = { title: "Local display diagnostics · P2Playr", robots: { index: false, follow: false } };

export default function LocalPlayerDiagnosticsPage() {
  // Static production exports bake this path into a 404. The harness is only
  // available from a developer-mode local server, never in the public catalog.
  if (process.env.NODE_ENV === "production" || process.env.P2PLAY_STATIC_EXPORT === "true") notFound();
  return <PlayerViewportLab />;
}
