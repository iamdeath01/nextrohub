"use client";

import { useState } from "react";
import { KeyRound, X } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { RecoveryCodeNotice } from "@/components/RecoveryCodeNotice";

export function RecoveryCodeModal({ onClose }: { onClose: () => void }) {
  const { rotateRecoveryCode } = useAuth();
  const [password, setPassword] = useState("");
  const [issuedCode, setIssuedCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function rotate(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      setIssuedCode(await rotateRecoveryCode(password));
      setPassword("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not replace your recovery code.");
    } finally {
      setBusy(false);
    }
  }

  const showingCode = Boolean(issuedCode);
  return <div className="modal-backdrop" role="presentation" onMouseDown={() => { if (!busy && !showingCode) onClose(); }}>
    <section className="setup-modal surface recovery-modal" role="dialog" aria-modal="true" aria-label="Account recovery code" onMouseDown={event => event.stopPropagation()}>
      {!busy && !showingCode && <button className="icon-button modal-close" onClick={onClose} aria-label="Close"><X size={20}/></button>}
      <div className="auth-mark"><KeyRound size={22}/></div>
      {showingCode ? <>
        <h2>Save your new recovery code.</h2>
        <RecoveryCodeNotice code={issuedCode} onContinue={onClose}/>
      </> : <>
        <span className="eyebrow">ACCOUNT SECURITY</span>
        <h2>Replace recovery code</h2>
        <p>Confirm your current password. This replaces any earlier recovery code and shows the new one once.</p>
        <form className="auth-form" onSubmit={event => void rotate(event)}>
          <label>Current password<input type="password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} disabled={busy}/></label>
          {error && <div className="inline-error" role="alert">{error}</div>}
          <button className="button button-primary full" disabled={busy}>{busy ? "Creating code…" : "Create new recovery code"}</button>
        </form>
      </>}
    </section>
  </div>;
}
