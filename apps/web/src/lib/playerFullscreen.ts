type FullscreenDocument = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => Promise<void> | void };
type FullscreenElement = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };

// Keep the game, touch overlay, and exit button together. Native video
// fullscreen on iPhone removes the touch overlay, so use an expanded player
// when container fullscreen is unavailable instead.
export async function togglePlayerFullscreen(element: HTMLElement, doc: Document, expanded: boolean): Promise<"off" | "native" | "expanded"> {
  const document = doc as FullscreenDocument;
  const active = document.fullscreenElement || document.webkitFullscreenElement;
  if (expanded || active) {
    if (active) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      try { await exit?.call(document); } catch { /* The expanded UI can still be dismissed. */ }
    }
    return "off";
  }
  const target = element as FullscreenElement;
  const enter = target.requestFullscreen || target.webkitRequestFullscreen;
  if (!enter) return "expanded";
  try { await enter.call(target); return "native"; }
  catch { return "expanded"; }
}
