"use client";

import { useState } from "react";
import { Check, Copy, Download } from "lucide-react";

export function RecoveryCodeNotice({ code, onContinue }: { code: string; onContinue: () => void }) {
  const [copied, setCopied] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState("");

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setError("");
    } catch {
      setError("Clipboard access is unavailable. Select the code and copy it manually.");
    }
  }

  function downloadCode() {
    const file = new Blob([`P2Playr account recovery backup\n\nRecovery code: ${code}\n\nKeep this file private. Anyone with this code and your email can reset your password.\nOn p2playr.com choose Sign in, then Forgot your password, then I have my saved backup code.\nThis code is replaced after use. Save the new code after resetting your password.\n`], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = "P2Playr-account-recovery.txt";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <div className="recovery-code-panel" style={{ display: "grid", gap: 14, marginTop: 16 }}>
    <span className="eyebrow">SAVE YOUR ACCOUNT RECOVERY CODE</span>
    <p>This is your password-reset backup, shown once after signup or replacement. Download it or save it in your password manager. It is not emailed or saved to browser storage.</p>
    <code className="recovery-code-value" aria-label="One-time account recovery code" style={{ display: "block", padding: 14, borderRadius: 10, background: "#111a16", color: "#d8ffb1", fontSize: 15, overflowWrap: "anywhere", userSelect: "all" }}>{code}</code>
    {error && <div className="inline-error" role="alert">{error}</div>}
    <button className="button button-outline full" type="button" onClick={() => void copyCode()}><Copy size={16}/>{copied ? "Copied recovery code" : "Copy recovery code"}</button>
    <button className="button button-outline full" type="button" onClick={downloadCode}><Download size={16}/> Download recovery backup</button>
    <label className="recovery-code-confirm" style={{ display: "flex", alignItems: "center", gap: 9 }}><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)}/><span>I have stored this code somewhere private.</span></label>
    <button className="button button-primary full" type="button" disabled={!acknowledged} onClick={onContinue}><Check size={17}/> Continue</button>
    <small>Keep it out of screenshots and messages. You can replace it later while signed in.</small>
  </div>;
}
