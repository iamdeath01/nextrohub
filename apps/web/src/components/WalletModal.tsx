"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, Coins, RefreshCw, X } from "lucide-react";
import { api, post } from "@/lib/api";

type WalletEntry = {
  id: string;
  kind: string;
  amountUnits: number;
  counterpartyName?: string;
  sessionId?: string;
  createdAt: string;
};
type Wallet = { balanceUnits: number; scale: 100; ledger: WalletEntry[] };

function entryName(kind: string) {
  return ({
    transfer_sent: "Coins sent",
    transfer_received: "Coins received",
    session_spend: "Game session",
    session_earn: "Hosting earnings",
    session_refund: "Session refund",
  } as Record<string, string>)[kind] || "Wallet activity";
}

export function WalletModal({ onClose }: { onClose: () => void }) {
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const idempotencyKey = useRef("");

  async function refresh() {
    setLoading(true);
    try {
      setWallet(await api<Wallet>("/coins/wallet"));
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load your wallet.");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { void refresh(); }, []);

  async function transfer(event: FormEvent) {
    event.preventDefault();
    const count = Number(amount);
    if (!Number.isSafeInteger(count) || count <= 0) {
      setError("Enter a whole number of coins greater than zero.");
      return;
    }
    if (!wallet || !Number.isSafeInteger(count * wallet.scale)) {
      setError("Your wallet is unavailable or the amount is too large.");
      return;
    }
    setBusy(true); setError(""); setMessage("");
    if (!idempotencyKey.current) idempotencyKey.current = crypto.randomUUID();
    try {
      await post("/coins/transfer", {
        recipient: email.trim(),
        amountUnits: count * wallet.scale,
        idempotencyKey: idempotencyKey.current,
      });
      idempotencyKey.current = "";
      setEmail(""); setAmount("");
      setMessage(`Sent ${count} ${count === 1 ? "coin" : "coins"}.`);
      await refresh();
    } catch (cause) {
      // Keep the idempotency key so a retry is safe if the response was lost.
      setError(cause instanceof Error ? cause.message : "Could not send coins.");
    } finally { setBusy(false); }
  }

  return <div className="modal-backdrop" onMouseDown={onClose}>
    <section className="setup-modal surface" role="dialog" aria-modal="true" aria-label="Coin wallet" onMouseDown={event => event.stopPropagation()}>
      <div className="modal-heading"><div><span className="eyebrow"><Coins size={14}/> P2PLAYR WALLET</span><h2>Your coins</h2><p>Earn coins from coin-funded hosting sessions, spend them on play, or send them to another account.</p></div><button className="icon-button" onClick={onClose} aria-label="Close wallet"><X size={20}/></button></div>
      <div className="surface" style={{ padding: 20, marginTop: 18, background: "#111a16" }}>
        <span className="eyebrow">AVAILABLE BALANCE</span>
        <strong style={{ display: "flex", alignItems: "center", gap: 9, fontSize: 32, marginTop: 8 }}><Coins size={24}/>{loading ? "…" : wallet ? (wallet.balanceUnits / wallet.scale).toLocaleString(undefined, { maximumFractionDigits: 2 }) : "—"}</strong>
        <small className="field-hint" style={{ display: "block", marginTop: 5 }}>Coins are internal platform credits. They can be transferred between accounts, but cannot be bought, redeemed, or converted to cash.</small>
      </div>
      <form className="setup-form" onSubmit={event => void transfer(event)}>
        <label>Recipient account email<input type="email" autoComplete="email" required maxLength={254} value={email} onChange={event => { setEmail(event.target.value); idempotencyKey.current = ""; }} placeholder="friend@example.com"/></label>
        <label>Coins to send<input type="number" required min="1" step="1" inputMode="numeric" value={amount} onChange={event => { setAmount(event.target.value); idempotencyKey.current = ""; }}/></label>
        {error && <div className="inline-error" role="alert">{error}</div>}{message && <div className="picker-summary" role="status">{message}</div>}
        <button className="button button-primary full" disabled={busy || loading || !wallet || Number(amount) * wallet.scale > wallet.balanceUnits}>{busy ? "Sending…" : "Send coins"}<ArrowUpRight size={17}/></button>
      </form>
      <div className="section-heading" style={{ padding: "28px 0 12px" }}><div><h3>Recent activity</h3></div><button className="button button-outline" onClick={() => void refresh()} disabled={loading}><RefreshCw size={15}/> Refresh</button></div>
      {wallet?.ledger.length ? <div className="earnings-table surface">{wallet.ledger.slice(0, 12).map(item => <div className="earnings-row" key={item.id} style={{ gridTemplateColumns: "1fr auto" }}><span><strong>{item.amountUnits > 0 ? <ArrowDownLeft size={14}/> : <ArrowUpRight size={14}/>} {entryName(item.kind)}</strong><small style={{ display: "block" }}>{item.counterpartyName || (item.sessionId ? `Session ${item.sessionId.slice(0, 8)}` : new Date(item.createdAt).toLocaleString())}</small></span><strong>{item.amountUnits > 0 ? "+" : ""}{(item.amountUnits / wallet.scale).toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong></div>)}</div> : <div className="earnings-empty surface">{loading ? "Loading wallet activity…" : "Your coin activity will appear here. Coin-funded hosting and play sessions will update this ledger."}</div>}
      <small className="field-hint" style={{ display: "block", marginTop: 12 }}>Coin sends are final. Check the recipient account before sending. Coin purchase and cash withdrawal are not available.</small>
    </section>
  </div>;
}
