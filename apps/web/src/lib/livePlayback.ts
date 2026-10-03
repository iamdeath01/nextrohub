export type PlaybackRange = { start: number; end: number };

export function receiverBufferTarget(jitterMs = 0, lossPercent = 0) {
  const jitter = Number.isFinite(jitterMs) ? Math.max(0, jitterMs) : 0;
  return Math.min(100, Math.max(20, Math.ceil(jitter * 1.5) + (lossPercent > 5 ? 20 : 0)));
}

// Stay near the newest complete buffered fragment. Seek only inside a valid
// range; routine small delays use a bounded rate adjustment instead of a seek
// after every append, which is expensive on mobile hardware decoders.
export function relayPlaybackPlan(current: number, ranges: PlaybackRange[], paused: boolean, seeking: boolean) {
  const latest = ranges.at(-1);
  if (!latest || !Number.isFinite(current) || latest.end <= latest.start || seeking) return { rate: 1 };
  const ahead = latest.end - current;
  const target = Math.max(latest.start, latest.end - 0.09);
  if (current < latest.start || current >= latest.end || ahead > 0.4) return { seek: target, rate: 1 };
  return { rate: !paused && ahead > 0.18 ? 1.08 : 1 };
}

type RelayVideo = Pick<HTMLMediaElement, "readyState" | "currentTime" | "paused" | "seeking" | "playbackRate" | "buffered">;

// A pruned/stalled MSE player may have metadata but no frame at currentTime.
// Recover its timestamp before requiring a decoded frame; otherwise it can
// wait forever for data that has already been removed from the SourceBuffer.
// The return value is only permission to confirm actual decoded playback.
export function recoverRelayPlayback(video: RelayVideo): boolean {
  if (video.readyState < 1) return false;
  const ranges = Array.from({ length: video.buffered.length }, (_, index) => ({
    start: video.buffered.start(index), end: video.buffered.end(index),
  }));
  const plan = relayPlaybackPlan(video.currentTime, ranges, video.paused, video.seeking);
  if (plan.seek !== undefined) video.currentTime = plan.seek;
  if (video.playbackRate !== plan.rate) video.playbackRate = plan.rate;
  return plan.seek === undefined && video.readyState >= 2 && !video.seeking;
}
