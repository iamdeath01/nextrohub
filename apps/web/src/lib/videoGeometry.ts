export type VideoFit = "contain" | "cover";

export type Rect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type VideoGeometry = {
  /** Full rectangle occupied by the video element. */
  viewport: Rect;
  /** Full scaled source image; can extend beyond viewport when fit is cover. */
  image: Rect;
  /** Visible part of the source image, used to place touch controls. */
  controls: Rect;
};

function intersection(a: Rect, b: Rect): Rect {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.left + a.width, b.left + b.width);
  const bottom = Math.min(a.top + a.height, b.top + b.height);
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

export function videoGeometry(viewport: Rect, sourceWidth: number, sourceHeight: number, fit: VideoFit): VideoGeometry {
  if (viewport.width <= 0 || viewport.height <= 0 || sourceWidth <= 0 || sourceHeight <= 0) {
    return { viewport, image: viewport, controls: viewport };
  }
  const widthScale = viewport.width / sourceWidth;
  const heightScale = viewport.height / sourceHeight;
  const scale = fit === "cover" ? Math.max(widthScale, heightScale) : Math.min(widthScale, heightScale);
  const image = {
    left: viewport.left + (viewport.width - sourceWidth * scale) / 2,
    top: viewport.top + (viewport.height - sourceHeight * scale) / 2,
    width: sourceWidth * scale,
    height: sourceHeight * scale,
  };
  return { viewport, image, controls: fit === "cover" ? viewport : intersection(viewport, image) };
}

/** Convert a screen point to normalized source-image coordinates. Letterbox taps are ignored. */
export function pointToVideo(x: number, y: number, geometry: VideoGeometry, fit: VideoFit): { x: number; y: number } | null {
  const { viewport, image, controls } = geometry;
  if (image.width <= 0 || image.height <= 0 || controls.width <= 0 || controls.height <= 0) return null;
  if (x < controls.left || y < controls.top || x > controls.left + controls.width || y > controls.top + controls.height) return null;
  if (x < viewport.left || y < viewport.top || x > viewport.left + viewport.width || y > viewport.top + viewport.height) return null;
  const sourceX = (x - image.left) / image.width;
  const sourceY = (y - image.top) / image.height;
  if (fit === "contain" && (sourceX < 0 || sourceX > 1 || sourceY < 0 || sourceY > 1)) return null;
  return { x: Math.max(0, Math.min(1, sourceX)), y: Math.max(0, Math.min(1, sourceY)) };
}
