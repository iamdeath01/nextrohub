import { validHmac } from "./security.js";
import type { Config } from "./config.js";

export interface ProviderPayment { id: string; order_id: string; amount: number; currency: string; status: string; captured?: boolean; }
interface ProviderOrder { id: string; amount: number; currency: string; }
interface ProviderRefund { id: string; amount: number; status: string; notes?: Record<string, string>; }
interface ProviderTransfer { id: string; amount: number; notes?: Record<string, string>; }

export class Razorpay {
  constructor(private readonly config: Config) {}

  configured(): boolean { return Boolean(this.config.razorpayKeyId && this.config.razorpayKeySecret); }

  private async call<T>(path: string, method: "GET" | "POST" = "GET", body?: unknown): Promise<T> {
    if (!this.configured()) throw new Error("Razorpay credentials are not configured");
    const response = await fetch(`https://api.razorpay.com/v1${path}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${this.config.razorpayKeyId}:${this.config.razorpayKeySecret}`).toString("base64")}`,
        "Content-Type": "application/json"
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new Error(`Razorpay request failed (${response.status})`);
    return await response.json() as T;
  }

  createOrder(amountPaise: number, receipt: string): Promise<ProviderOrder> {
    return this.call("/orders", "POST", { amount: amountPaise, currency: "INR", receipt, partial_payment: false });
  }

  fetchPayment(paymentId: string): Promise<ProviderPayment> {
    return this.call(`/payments/${encodeURIComponent(paymentId)}`);
  }

  fetchRefund(refundId: string): Promise<ProviderRefund> {
    return this.call(`/refunds/${encodeURIComponent(refundId)}`);
  }

  async ensureRefund(paymentId: string, amountPaise: number, sessionId: string): Promise<ProviderRefund | null> {
    if (amountPaise <= 0) return null;
    const previous = await this.call<{ items: ProviderRefund[] }>(`/payments/${encodeURIComponent(paymentId)}/refunds`);
    const existing = previous.items.find((item) => item.notes?.p2play_session_id === sessionId);
    if (existing) {
      if (existing.amount !== amountPaise) throw new Error("Existing refund amount differs from finalized usage");
      return existing;
    }
    const result = await this.call<ProviderRefund>(`/payments/${encodeURIComponent(paymentId)}/refund`, "POST", {
      amount: amountPaise,
      notes: { p2play_session_id: sessionId }
    });
    return result;
  }

  async ensureTransfer(paymentId: string, linkedAccountId: string, amountPaise: number, sessionId: string): Promise<string> {
    const previous = await this.call<{ items: ProviderTransfer[] }>(`/payments/${encodeURIComponent(paymentId)}/transfers`);
    const existing = previous.items.find((item) => item.notes?.p2play_session_id === sessionId);
    if (existing) {
      if (existing.amount !== amountPaise) throw new Error("Existing transfer amount differs from finalized usage");
      return existing.id;
    }
    const result = await this.call<{ items: ProviderTransfer[] }>(`/payments/${encodeURIComponent(paymentId)}/transfers`, "POST", {
      transfers: [{ account: linkedAccountId, amount: amountPaise, currency: "INR", on_hold: false,
        notes: { p2play_session_id: sessionId } }]
    });
    const transferId = result.items?.[0]?.id;
    if (!transferId) throw new Error("Razorpay did not return a transfer ID");
    return transferId;
  }

  validCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean {
    return validHmac(`${orderId}|${paymentId}`, signature, this.config.razorpayKeySecret);
  }

  validWebhook(rawBody: Buffer, signature: string | undefined): boolean {
    return validHmac(rawBody, signature, this.config.razorpayWebhookSecret);
  }
}

export function isCapturedPayment(payment: ProviderPayment, orderId: string, expectedAmount: number): boolean {
  return payment.order_id === orderId && payment.amount === expectedAmount &&
    payment.currency === "INR" && payment.status === "captured";
}

export function paymentConfirmationDecision(existingPaymentId: string | null, incomingPaymentId: string,
  status: string, expired: boolean): "confirm" | "replay" | "conflict" | "expired" {
  if (existingPaymentId) return existingPaymentId === incomingPaymentId ? "replay" : "conflict";
  if (status !== "reserved") return "conflict";
  return expired ? "expired" : "confirm";
}
