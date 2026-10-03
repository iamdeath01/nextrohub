"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, Coins, RefreshCw, X } from "lucide-react";
import { api, post } from "@/lib/api";
import { clearInviteCodeFragment, inviteCodeFromFragment } from "@/lib/inviteCode";

type WalletEntry = {
  id: string;
  kind: string;
  amountCoinUnits: number;
  coinScale: number;
  currency: "COIN";
  counterpartyName?: string;
  sessionId?: string;
  reason?: string | null;
  createdAt: string;
};
type Wallet = {
  balanceCoinUnits: number;
  earnedCoinUnits: number;
  coinScale: number;
  ledger: WalletEntry[];
  inviteClaim?: { eligible: boolean; inviteRequired: boolean; starterCoinUnits?: number };
};

function entryName(kind: string) {
  return ({
    transfer_sent: "Coins sent",
    transfer_received: "Coins received",
    session_spend: "Game session",
    session_earn: "Hosting earnings",
    session_refund: "Session refund",
    starter_grant: "Starter coins",
  } as Record<string, string>)[kind] || "Wallet activity";
}

function coinAmount(units: number, scale: number) {
  return (units / (scale || 100)).toLocaleString(undefined, { maximumFractionDigits: 2 });
}

export function WalletModal({ onClose }: { onClose: () => void }) {
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [amount, setAmount] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [message, setMessage] = useState("");
  const idempotencyKey = useRef("");

  async function refresh() {
    setLoading(true);
    try {
      setWallet(await api<Wallet>("/coins/wallet"));
      setLoadError("");
    } catch {
      setLoadError("Could not load your wallet balance or activity.");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { const code = inviteCodeFromFragment(); if (code) setInviteCode(current => current || code); void refresh(); }, []);

  async function transfer(event: FormEvent) {
    event.preventDefault();
    const count = Number(amount);
    if (!Number.isSafeInteger(count) || count <= 0) {
      setError("Enter a whole number of coins greater than zero.");
      return;
    }
    if (!wallet || !Number.isSafeInteger(count * wallet.coinScale)) {
      setError("Your wallet is unavailable or the amount is too large.");
      return;
    }
    setBusy(true); setError(""); setMessage("");
    if (!idempotencyKey.current) idempotencyKey.current = crypto.randomUUID();
    try {
      await post("/coins/transfer", {
        recipient: email.trim(),
        amountCoinUnits: count * wallet.coinScale,
        idempotencyKey: idempotencyKey.current,
      });
      idempotencyKey.current = "";
      setEmail(""); setAmount("");
      setMessage(`Sent ${count} ${count === 1 ? "coin" : "coins"}.`);
      await refresh();
    } catch (cause) {
      // Keep the key so retrying after a lost response cannot send twice.
      setError(cause instanceof Error ? cause.message : "Could not send coins.");
    } finally { setBusy(false); }
  }

  async function claimStarterCoins(event: FormEvent) {
    event.preventDefault();
    const code = inviteCode.trim();
    if (!code) {
      setError("Enter the one-time pilot invite code you received.");
      return;
    }
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await post<{ claimed: boolean; amountCoinUnits: number; balanceCoinUnits: number; coinScale: number }>("/coins/invites/redeem", { code });
      clearInviteCodeFragment(code);
      setInviteCode("");
      setMessage(`Starter invite redeemed. ${coinAmount(result.amountCoinUnits, result.coinScale)} coins added.`);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not claim starter coins. You can retry with the same invite code.");
    } finally { setBusy(false); }
  }

  return <div className="modal-backdrop" onMouseDown={onClose}>
    <section className="setup-modal surface" role="dialog" aria-modal="true" aria-label="Coin wallet" onMouseDown={event => event.stopPropagation()}>
      <div className="modal-heading"><div><span className="eyebrow"><Coins size={14}/> P2PLAYR WALLET</span><h2>Your coins</h2><p>Earn coins from qualifying hosted sessions, spend them on play, or send them to another account.</p></div><button className="icon-button" onClick={onClose} aria-label="Close wallet"><X size={20}/></button></div>
      <div className="surface" style={{ padding: 20, marginTop: 18, background: "#111a16" }}>
        <span className="eyebrow">AVAILABLE BALANCE</span>
        <strong style={{ display: "flex", alignItems: "center", gap: 9, fontSize: 32, marginTop: 8 }}><Coins size={24}/>{loading ? "…" : wallet ? coinAmount(wallet.balanceCoinUnits, wallet.coinScale) : "—"}</strong>
        {wallet && <small className="field-hint" style={{ display: "block", marginTop: 5 }}>Earned from hosting: {coinAmount(wallet.earnedCoinUnits, wallet.coinScale)} coins</small>}
        {loadError && <div className="picker-summary" role="alert" style={{ marginTop: 12 }}><span>{loadError}</span><button className="button button-outline" type="button" onClick={() => void refresh()} disabled={loading || busy}>Retry wallet</button></div>}
      </div>
      {wallet?.inviteClaim?.inviteRequired === false && <p className="field-hint" style={{ marginTop: 16 }}>New accounts start with {coinAmount(wallet.inviteClaim.starterCoinUnits ?? 10_000, wallet.coinScale)} coins, credited automatically. No invite code is needed.</p>}
      {wallet?.inviteClaim?.eligible && <form className="setup-form" onSubmit={event => void claimStarterCoins(event)}>
        <div><strong>Redeem an existing invitation</strong><p className="field-hint">Use an invitation already issued to this account. Its credit is separate from the new-account starter balance.</p></div>
        <label>Pilot invite code<input autoComplete="off" maxLength={160} value={inviteCode} onChange={event => setInviteCode(event.target.value)} placeholder="Enter the code you received" disabled={busy}/></label>
        <button className="button button-outline full" disabled={busy || loading || !inviteCode.trim()}><Coins size={17}/>{busy ? "Checking invite…" : "Claim starter coins"}</button>
      </form>}
      <form className="setup-form" onSubmit={event => void transfer(event)}>
        <label>Recipient account email<input type="email" autoComplete="email" required maxLength={254} value={email} onChange={event => { setEmail(event.target.value); idempotencyKey.current = ""; }} placeholder="friend@example.com" disabled={busy}/></label>
        <label>Coins to send<input type="number" required min="1" step="1" inputMode="numeric" value={amount} onChange={event => { setAmount(event.target.value); idempotencyKey.current = ""; }} disabled={busy}/></label>
        {error && <div className="inline-error" role="alert">{error}</div>}{message && <div className="picker-summary" role="status">{message}</div>}
        <button className="button button-primary full" disabled={busy || loading || !wallet || Number(amount) * wallet.coinScale > wallet.balanceCoinUnits}>{busy ? "Working…" : "Send coins"}<ArrowUpRight size={17}/></button>
      </form>
      <div className="section-heading" style={{ padding: "28px 0 12px" }}><div><h3>Recent activity</h3></div><button className="button button-outline" onClick={() => void refresh()} disabled={loading || busy}><RefreshCw size={15}/> Refresh</button></div>
      {wallet?.ledger.length ? <div className="earnings-table surface">{wallet.ledger.slice(0, 12).map(item => <div className="earnings-row" key={item.id} style={{ gridTemplateColumns: "1fr auto" }}><span><strong>{item.amountCoinUnits > 0 ? <ArrowDownLeft size={14}/> : <ArrowUpRight size={14}/>} {entryName(item.kind)}</strong><small style={{ display: "block" }}>{item.counterpartyName || item.reason || new Date(item.createdAt).toLocaleString()}</small></span><strong>{item.amountCoinUnits > 0 ? "+" : ""}{coinAmount(item.amountCoinUnits, item.coinScale)}</strong></div>)}</div> : <div className="earnings-empty surface">{loading ? "Loading wallet activity…" : "Your coin activity will appear here."}</div>}
    </section>
  </div>;
}
