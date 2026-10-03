"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, CircleHelp, LoaderCircle, MonitorPlay, ShieldCheck, UserRound } from "lucide-react";
import { AuthModal } from "@/components/AuthModal";
import { useAuth } from "@/components/AuthProvider";
import { ApiError, post } from "@/lib/api";

type HostSigninDetails = { pcName: string; expiresAt: string; approved: boolean };
type RequestStatus = "checking" | "ready" | "connected" | "expired" | "invalid" | "error";
const HOST_APP_SETUP_URL = "/downloads/P2PlayrHostSetup.exe";
const REQUEST_TOKEN = /^[A-Za-z0-9_-]{43}$/;

function requestError(cause: unknown) {
  return cause instanceof Error ? cause.message : "Could not check this sign-in request.";
}

export default function HostSigninPage() {
  const { user, loading: authLoading, logout } = useAuth();
  const requestToken = useRef("");
  const detailsRevision = useRef(0);
  const [details, setDetails] = useState<HostSigninDetails | null>(null);
  const [status, setStatus] = useState<RequestStatus>("checking");
  const [detailsError, setDetailsError] = useState("");
  const [approvalError, setApprovalError] = useState("");
  const [approvedForEmail, setApprovedForEmail] = useState<string | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [approving, setApproving] = useState(false);

  const checkRequest = useCallback(async () => {
    const token = requestToken.current;
    if (!token) return;
    const revision = ++detailsRevision.current;
    setStatus("checking");
    setDetailsError("");
    try {
      const result = await post<HostSigninDetails>("/host/signin/details", { request: token });
      if (revision !== detailsRevision.current) return;
      setDetails(result);
      setStatus(result.approved ? "connected" : "ready");
    } catch (cause) {
      if (revision !== detailsRevision.current) return;
      if (cause instanceof ApiError && cause.status === 410) {
        setStatus("expired");
        setDetailsError("");
      } else {
        setStatus("error");
        setDetailsError(requestError(cause));
      }
    }
  }, []);

  useEffect(() => {
    const pageUrl = new URL(window.location.href);
    const token = pageUrl.searchParams.get("request") || requestToken.current || "";
    pageUrl.searchParams.delete("request");
    window.history.replaceState(window.history.state, "", `${pageUrl.pathname}${pageUrl.search}${pageUrl.hash}`);

    if (!REQUEST_TOKEN.test(token)) {
      setStatus("invalid");
      return;
    }
    requestToken.current = token;
    void checkRequest();
    return () => { detailsRevision.current += 1; };
  }, [checkRequest]);

  async function connectThisPc() {
    const token = requestToken.current;
    if (!token || !user) return;
    setApproving(true);
    setApprovalError("");
    try {
      const result = await post<{ ok: boolean }>("/host/signin/approve", { request: token });
      if (!result.ok) throw new Error("This PC could not be connected. Try again from the Host app.");
      setApprovedForEmail(user.email);
      setDetails(current => current ? { ...current, approved: true } : current);
      setStatus("connected");
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 410) {
        setStatus("expired");
        setApprovalError("");
      } else {
        setApprovalError(requestError(cause));
      }
    } finally {
      setApproving(false);
    }
  }

  async function switchAccount() {
    try { await logout(); setAuthOpen(true); }
    catch (cause) { setApprovalError(requestError(cause)); }
  }

  const connected = status === "connected";
  const expired = status === "expired";

  return <>
    <div className="host-signin-page">
      <header className="host-signin-header">
        <Link href="/" className="brand" aria-label="P2Playr home"><span className="brand-mark"><MonitorPlay size={19}/></span><span>P2Playr</span></Link>
        <Link href="/host" className="host-signin-dashboard">Host dashboard <ArrowRight size={15}/></Link>
      </header>

      <main className="host-signin-main">
        <section className="host-signin-card surface" aria-labelledby="host-signin-title">
          <div className={`host-signin-icon ${connected ? "is-connected" : ""}`}>
            {connected ? <Check size={25}/> : <ShieldCheck size={25}/>}
          </div>
          <span className="eyebrow">P2PLAYR HOST</span>
          <h1 id="host-signin-title">{connected ? "This PC is approved." : expired ? "This sign-in has expired." : "Sign in to connect your PC."}</h1>

          {status === "checking" && <div className="host-signin-state" role="status"><LoaderCircle size={20} className="spin"/><span>Checking the Host app request…</span></div>}
          {status === "invalid" && <div className="host-signin-state host-signin-error" role="alert"><CircleHelp size={20}/><span>Open this page using the sign-in link from the P2Playr Host app.</span></div>}
          {status === "error" && <div className="host-signin-state host-signin-error" role="alert"><CircleHelp size={20}/><span>{detailsError}</span><button className="button button-outline" onClick={() => void checkRequest()}>Try again</button></div>}

          {(status === "ready" || connected) && details && <>
            <div className="host-signin-device"><MonitorPlay size={20}/><div><span>PC to connect</span><strong>{details.pcName}</strong></div></div>
            {connected ? <>
              <div className="host-signin-success" role="status"><Check size={18}/><span>{approvedForEmail ? `${details.pcName} is approved for ${approvedForEmail}.` : `${details.pcName} has been approved.`} Return to the P2Playr Host app; it will finish connecting automatically.</span></div>
              <Link href="/host" className="button button-primary full">Open host dashboard <ArrowRight size={17}/></Link>
            </> : <>
              {authLoading ? <div className="host-signin-state" role="status"><LoaderCircle size={18} className="spin"/><span>Checking your account…</span></div> : user ? <>
                <div className="host-signin-account"><UserRound size={18}/><div><span>Signed in as</span><strong>{user.email}</strong></div><button className="text-switch" onClick={switchAccount}>Use another account</button></div>
                <p className="host-signin-copy">Connect this PC to your account. Only approve if you started sign-in in the Host app on this PC.</p>
                {approvalError && <div className="inline-error" role="alert">{approvalError}</div>}
                <button className="button button-primary full" onClick={() => void connectThisPc()} disabled={approving}>{approving ? <><LoaderCircle size={17} className="spin"/> Connecting…</> : <>Connect this PC <ArrowRight size={17}/></>}</button>
              </> : <>
                <p className="host-signin-copy">Sign in or create an account, then confirm which account should own this PC.</p>
                <button className="button button-primary full" onClick={() => setAuthOpen(true)}>Sign in or create an account <ArrowRight size={17}/></button>
              </>}
            </>}
          </>}

          {expired && <div className="host-signin-expired" role="status">
            <p>For your security, this request can only be used once and has a short expiry. Return to the Host app and choose <strong>Sign in</strong> again to start a new request.</p>
            <a className="button button-secondary full" href={HOST_APP_SETUP_URL} download>Download the Windows Host app <ArrowRight size={17}/></a>
          </div>}

          <div className="host-signin-footer"><Link href="/host">Host dashboard</Link><span>·</span><Link href="/">Browse community games</Link></div>
        </section>
      </main>
    </div>
    {authOpen && <AuthModal onClose={() => setAuthOpen(false)}/>}
  </>;
}
