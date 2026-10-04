/** Integer totals can replace older packets without losing displacement.
 * Epoch changes invalidate motion abandoned on blur/disconnect. */
export class CumulativeCamera {
  private epoch = 0;
  private x = 0;
  private y = 0;
  add(dx: number, dy: number) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    this.x += Math.max(-32000, Math.min(32000, dx));
    this.y += Math.max(-32000, Math.min(32000, dy));
  }
  snapshot() { return { type: "camera" as const, epoch: this.epoch, total_x: Math.round(this.x), total_y: Math.round(this.y) }; }
  reset() { this.epoch = (this.epoch + 1) >>> 0; this.x = this.y = 0; }
}
