"use client";

import { useEffect, useState } from "react";
import { Clock3, Coins, RefreshCw, X } from "lucide-react";
import { api, rupees } from "@/lib/api";

type PlayerSession = {
  id: string;
  gameTitle: string;
  machineName: string;
  status: string;
  paymentMode: string | null;
  prepayCoinUnits: number;
  chargeCoinUnits: number | null;
  coinScale: number;
  prepayAmountPaise: number;
  hostEarningsPaise: number | null;
  refundAmountPaise: number | null;
  amountPaise: number | null;
  durationSeconds: number | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  reason: string | null;
};

function sessionDate(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function duration(seconds: number | null) {
  if (seconds === null) return "—";
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

function coinAmount(units: number, scale: number) {
  return `${(units / (scale || 100)).toLocaleString(undefined, { maximumFractionDigits: 2 })} coins`;
}

export function SessionHistoryModal({ onClose }: { onClose: () => void }) {
  const [sessions, setSessions] = useState<PlayerSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function refresh() {
    setLoading(true); setError("");
    try {
      const result = await api<{ sessions: PlayerSession[] }>("/me/sessions");
      setSessions(result.sessions);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load your play history.");
    } finally { setLoading(false); }
  }
  useEffect(() => { void refresh(); }, []);

  return <div className="modal-backdrop" onMouseDown={onClose}>
    <section className="setup-modal surface" role="dialog" aria-modal="true" aria-label="Play history" onMouseDown={event => event.stopPropagation()}>
      <div className="modal-heading"><div><span className="eyebrow"><Clock3 size={14}/> ACCOUNT</span><h2>Play history</h2><p>Your recent 20 sessions, including current and ended play.</p></div><button className="icon-button" onClick={onClose} aria-label="Close play history"><X size={20}/></button></div>
      <div className="section-heading" style={{ padding: "18px 0 12px" }}><div><h3>Recent sessions</h3></div><button className="button button-outline" onClick={() => void refresh()} disabled={loading}><RefreshCw size={15}/> Refresh</button></div>
      {error ? <div className="picker-state"><h3>Couldn’t load play history</h3><p>{error}</p><button className="button button-secondary" onClick={() => void refresh()}>Try again</button></div>
        : loading ? <div className="earnings-empty surface">Loading your sessions…</div>
          : sessions.length ? <div className="earnings-table surface">{sessions.map(session => <article className="earnings-row" key={session.id} style={{ gridTemplateColumns: "1fr auto" }}>
            <span><strong>{session.gameTitle}</strong><small style={{ display: "block" }}>{session.machineName} · {session.status.replaceAll("_", " ")} · {sessionDate(session.createdAt)}{session.durationSeconds !== null ? ` · ${duration(session.durationSeconds)}` : ""}</small>
              {session.paymentMode === "coins" ? <small style={{ display: "block" }}>Reserved {coinAmount(session.prepayCoinUnits, session.coinScale)} · Charged {session.chargeCoinUnits === null ? "pending" : coinAmount(session.chargeCoinUnits, session.coinScale)}{session.refundAmountPaise ? ` · Refunded ${coinAmount(session.refundAmountPaise, 100)}` : ""}{session.hostEarningsPaise !== null ? ` · Host earned ${coinAmount(session.hostEarningsPaise, 100)}` : ""}</small> : session.refundAmountPaise ? <small style={{ display: "block" }}>Refunded {rupees(session.refundAmountPaise, 2)}</small> : null}
            </span>
            <strong>{session.paymentMode === "coins" ? <><Coins size={14}/> {session.chargeCoinUnits === null ? "Pending" : coinAmount(session.chargeCoinUnits, session.coinScale)}</> : session.amountPaise === null ? "—" : rupees(session.amountPaise, 2)}</strong>
          </article>)}</div>
            : <div className="earnings-empty surface">No play sessions yet. Choose an available game to get started.</div>}
      <small className="field-hint" style={{ display: "block", marginTop: 12 }}>Coin sessions show the finalized charge when available; ongoing sessions show their reserved amount.</small>
    </section>
  </div>;
}
