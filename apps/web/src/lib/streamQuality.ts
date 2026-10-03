export type StreamQualityPreference = "auto" | "standard" | "clear";
export function streamQualityLabel(reason: string) {
  const descriptions: Record<string, string> = {
    waitingForMeasurements: "Checking your connection",
    healthyConnection: "Stable connection",
    bitrateRaised: "Sharper picture",
    congestionDetected: "Reducing delay",
    decoderPressure: "Helping your device keep up",
    standardProfile: "Standard picture",
    standardBaseline: "Standard picture",
    networkHealthy: "Sharper picture",
    buildingHealthySamples: "Checking connection stability",
    waitingForHealthySamples: "Keeping the current picture",
    atQualityCap: "Picture quality set",
    rateChangeCooldown: "Checking connection stability",
    congestionCooldown: "Waiting for the connection to recover",
    congestion_packetLoss: "Reducing network loss",
    congestion_rttIncrease: "Reducing delay",
    congestion_networkJitter: "Helping uneven connections",
    congestion_jitterBufferGrowth: "Reducing playback backlog",
    congestion_decoderPressure: "Helping your device keep up",
    encoderRestartFailedAdaptiveDisabled: "Standard picture · automatic adjustment unavailable",
  };
  return descriptions[reason] || "Following your connection";
}
export type StreamQualityMeasurements = {
  packetLoss?: number; jitterMs?: number; rttMs?: number; decodeMs?: number;
  droppedFrames?: number; jitterBufferAverageMs?: number; jitterBufferMinimumMs?: number;
  bitrateMbps?: number;
};

// Unavailable browser stats stay absent. Treating missing stats as zero would
// tell the host to raise quality on a connection we have not measured.
export function streamQualityFeedback(metrics: StreamQualityMeasurements, preference: StreamQualityPreference, sampleMs: number) {
  if (!Number.isFinite(sampleMs) || sampleMs < 500 || sampleMs > 10000 || metrics.bitrateMbps === undefined) return null;
  const fields: Record<string, number> = {};
  for (const [wire, value] of [
    ["packetLossPct", metrics.packetLoss], ["jitterMs", metrics.jitterMs], ["rttMs", metrics.rttMs],
    ["decodeMs", metrics.decodeMs], ["droppedFrames", metrics.droppedFrames],
    ["bufferMs", metrics.jitterBufferAverageMs], ["minBufferMs", metrics.jitterBufferMinimumMs],
    ["receivedMbps", metrics.bitrateMbps],
  ] as const) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) fields[wire] = value;
  }
  if (!("receivedMbps" in fields)) return null;
  return { type: "quality_feedback", preference, sampleMs: Math.round(sampleMs), ...fields };
}

export function readStreamQualityPreference(storage: Pick<Storage, "getItem">): StreamQualityPreference {
  try {
    const value = storage.getItem("p2playr-stream-quality");
    return value === "standard" || value === "clear" ? value : "auto";
  } catch { return "auto"; }
}
