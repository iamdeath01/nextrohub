/** Messages on the API's authenticated WebSocket signalling channels. */
export type SignalType =
  | "offer"
  | "answer"
  | "ice"
  | "status"
  | "playback_ready"
  | "heartbeat"
  | "session_start"
  | "session_status"
  | "stop_hosting"
  | "stop";

export interface SignalEnvelope<T = unknown> {
  type: SignalType;
  sessionId?: string;
  payload: T;
}

export interface SessionStartPayload {
  installationId: string;
}

export interface SdpPayload {
  sdp: string;
}

export interface IcePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

/** Messages on the WebRTC DataChannel labelled `input`. */
export type InputMessage =
  | { type: "key"; code: string; down: boolean }
  | { type: "mouse"; dx: number; dy: number; buttons?: number }
  | { type: "gamepad"; axes: number[]; buttons: number[] }
  | { type: "stop" };

/** Browser input is untrusted; the host must independently validate every field. */
export function isInputMessage(value: unknown): value is InputMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  if (message.type === "stop") return true;
  if (message.type === "key") {
    return typeof message.code === "string" && message.code.length <= 32 &&
      typeof message.down === "boolean";
  }
  if (message.type === "mouse") {
    return typeof message.dx === "number" && Number.isFinite(message.dx) &&
      typeof message.dy === "number" && Number.isFinite(message.dy) &&
      (message.buttons === undefined ||
        (typeof message.buttons === "number" && Number.isInteger(message.buttons)));
  }
  if (message.type === "gamepad") {
    return Array.isArray(message.axes) && message.axes.length <= 8 &&
      message.axes.every((axis) => typeof axis === "number" && Number.isFinite(axis)) &&
      Array.isArray(message.buttons) && message.buttons.length <= 32 &&
      message.buttons.every((button) => typeof button === "number" && Number.isFinite(button));
  }
  return false;
}
