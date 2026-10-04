"use client";

import { useEffect, useState } from "react";
import { ArrowRight, LockKeyhole, X } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { RecoveryCodeNotice } from "@/components/RecoveryCodeNotice";
import { post } from "@/lib/api";
import { clearInviteCodeFragment, inviteCodeFromFragment } from "@/lib/inviteCode";

type AuthMode = "login" | "register" | "recovery-help" | "recover";

export function AuthModal({ onClose, onSuccess, initialMode = "login" }: { onClose: () => void; onSuccess?: () => void; initialMode?: "login" | "register" }) {
  const { login, register, recover } = useAuth();
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [password, setPassword] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [issuedCode, setIssuedCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [inviteNote, setInviteNote] = useState("");
  const [inviteClaimed, setInviteClaimed] = useState(false);

  useEffect(() => { const code = inviteCodeFromFragment(); if (code) setInviteCode(current => current || code); }, []);

  function changeMode(next: AuthMode) {
    setMode(next);
    setPassword("");
    setRecoveryCode("");
    setError("");
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (mode === "register") {
        const code = await register(name.trim(), email.trim(), password);
        if (inviteCode.trim()) {
          try {
            const grant = await post<{ amountCoinUnits: number; coinScale: number }>("/coins/invites/redeem", { code: inviteCode.trim() });
            clearInviteCodeFragment(inviteCode.trim());
            setInviteClaimed(true);
            setInviteNote(`Invite redeemed. ${(grant.amountCoinUnits / grant.coinScale).toLocaleString(undefined, { maximumFractionDigits: 2 })} starter coins added.`);
          } catch (cause) {
            setInviteClaimed(false);
            setInviteNote(`Account created. This invite could not be redeemed: ${cause instanceof Error ? cause.message : "please try again from your wallet"} You can retry it from Coins & transfers.`);
          }
        } else {
          setInviteNote("");
          setInviteClaimed(false);
        }
        setIssuedCode(code);
        onSuccess?.();
      } else if (mode === "recover") {
        const code = await recover(email.trim(), recoveryCode.trim(), password);
        setIssuedCode(code);
        onSuccess?.();
      } else {
        await login(email.trim(), password);
        onSuccess?.();
        onClose();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : mode === "recover" ? "Could not recover your account." : "Could not sign in.");
    } finally {
      setBusy(false);
    }
  }

  const needsCodeAcknowledgement = Boolean(issuedCode);
  const title = mode === "login" ? "Welcome back." : mode === "register" ? "Get in the game." : mode === "recovery-help" ? "Forgot your password?" : "Reset with your backup code.";
  const description = mode === "login" ? "Sign in to play community games or manage the PCs connected to your account." : mode === "register" ? "Create an account to play community games. Connecting your own PC is optional." : mode === "recovery-help" ? "Your account recovery code is a private backup shown after signup or when you replace it in your account menu. It is not a code sent to your email." : "Use the backup code you saved after signup. After resetting your password, save the replacement code.";

  return <div className="modal-backdrop" role="presentation" onMouseDown={() => { if (!busy && !needsCodeAcknowledgement) onClose(); }}>
    <section className="auth-modal surface" role="dialog" aria-modal="true" aria-label={needsCodeAcknowledgement ? "Save your recovery code" : title} onMouseDown={event => event.stopPropagation()}>
      {!busy && !needsCodeAcknowledgement && <button className="icon-button modal-close" onClick={onClose} aria-label="Close"><X size={20}/></button>}
      <div className="auth-mark"><LockKeyhole size={22}/></div>
      {needsCodeAcknowledgement ? <>
        <h2>Save your recovery code.</h2>
        {inviteNote && <div className={inviteClaimed ? "picker-summary" : "inline-error"} role={inviteClaimed ? "status" : "alert"}>{inviteNote}</div>}
        <RecoveryCodeNotice code={issuedCode} onContinue={() => { setIssuedCode(""); onClose(); }}/>
      </> : <>
        <span className="eyebrow">YOUR PASS TO PLAY</span>
        <h2>{title}</h2>
        <p className="muted">{description}</p>
        {mode === "recovery-help" ? <div className="auth-form">
          <button className="button button-primary full" type="button" onClick={() => changeMode("recover")}>I have my saved backup code<ArrowRight size={18}/></button>
          <p className="muted">Look for a downloaded file named P2Playr-account-recovery.txt or the code in your password manager.</p>
          <div className="picker-summary"><strong>No saved code?</strong><p>Email password reset is not available yet. An account operator must verify ownership and reset your password. Do not create another account to recover your existing coins or games, and never share your backup code.</p></div>
        </div> : <form onSubmit={submit} className="auth-form">
          {mode === "register" && <label>Full name<input autoComplete="name" required minLength={2} value={name} onChange={event => setName(event.target.value)} placeholder="Your name" disabled={busy}/></label>}
          <label>Email<input autoComplete="email" type="email" required value={email} onChange={event => setEmail(event.target.value)} placeholder="you@example.com" disabled={busy}/></label>
          {mode === "register" && <label>Invite code <span className="optional">Optional</span><input autoComplete="off" maxLength={160} value={inviteCode} onChange={event => setInviteCode(event.target.value)} placeholder="Enter a code if you received one" disabled={busy}/><span className="field-hint">New accounts receive 100 starter coins automatically. You don’t need an invite code to play.</span></label>}
          {mode === "recover" && <label>Saved backup code<input autoComplete="off" required value={recoveryCode} onChange={event => setRecoveryCode(event.target.value)} placeholder="From your recovery file or password manager" disabled={busy}/><span className="field-hint">Shown after signup or when replaced in your account menu. This is not an email verification code.</span></label>}
          <label>{mode === "recover" ? "New password" : "Password"}<input autoComplete={mode === "login" ? "current-password" : "new-password"} type="password" required minLength={mode === "login" ? undefined : 10} value={password} onChange={event => setPassword(event.target.value)} placeholder={mode === "login" ? "Your password" : "At least 10 characters"} disabled={busy}/></label>
          {error && <div className="inline-error" role="alert">{error}</div>}
          <button className="button button-primary full" disabled={busy}>{busy ? "One moment…" : mode === "login" ? "Sign in" : mode === "register" ? "Create account" : "Reset password and sign in"}<ArrowRight size={18}/></button>
        </form>}
        {!busy && <div className="auth-switches">
          {mode === "login" ? <><button className="text-switch" onClick={() => changeMode("recovery-help")}>Forgot your password?</button><button className="text-switch" onClick={() => changeMode("register")}>New to P2Playr? Create an account</button></>
            : mode === "register" ? <button className="text-switch" onClick={() => changeMode("login")}>Already have an account? Sign in</button>
              : <button className="text-switch" onClick={() => changeMode("login")}>Back to sign in</button>}
        </div>}
      </>}
    </section>
  </div>;
}
