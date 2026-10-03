"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight, Check, ChevronDown, Coins, Copy, Download, Gamepad2, KeyRound, Laptop2, MonitorPlay, Plus, Power, Radio, RefreshCw, ShieldCheck, Signal, TrendingUp, UserRound, Wifi, X } from "lucide-react";
import { api, legacyRupees, patch, post, type Game, type Machine } from "@/lib/api";
import { AuthModal } from "@/components/AuthModal";
import { useAuth } from "@/components/AuthProvider";
import { WalletModal } from "@/components/WalletModal";
import { RecoveryCodeModal } from "@/components/RecoveryCodeModal";
import { hostPairingUiState, pairingExpiryDescription, parseHostPairingUrl } from "@/lib/hostPairing";
import { loadHostDashboardSections } from "@/lib/hostDashboard";
import { beginHostSetupIntent, finishHostSetupAuth, markHostSetupAuthenticated } from "@/lib/hostSetupIntent";
import type { PlatformPaymentConfig } from "@/lib/checkoutOptions";

type CoinWalletSummary = { balanceCoinUnits: number; earnedCoinUnits: number; coinScale: number };
type HostEarnings = {
  currency: "COIN";
  coinScale: number;
  totalCoinUnits: number;
  coinEarnings: Array<{ sessionId: string; machineId: string; amountCoinUnits: number; currency: "COIN"; coinScale: number; status: string; createdAt: string }>;
  legacyCashTotalPaise: number;
  legacyCashEarnings: Array<{ sessionId: string; machineId: string; amountPaise: number; currency: "INR"; status: string; createdAt: string }>;
};
type NewMachine = { name: string; publicHostName: string };

const HOST_AGENT_SETUP_URL = "/downloads/P2PlayrHostSetup.exe";

function dateLabel(value?: string) { return value ? new Date(value).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—"; }
function coinRate(units: number, scale: number) { return `${(units / (scale || 100)).toLocaleString(undefined, { maximumFractionDigits: 2 })} coins`; }

export default function HostPage() {
  const { user, loading: authLoading, logout } = useAuth();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [machinesLoaded, setMachinesLoaded] = useState(false);
  const [machineLoadError, setMachineLoadError] = useState("");
  const [earnings, setEarnings] = useState<HostEarnings | null>(null);
  const [coinWallet, setCoinWallet] = useState<CoinWalletSummary | null>(null);
  const [platformConfig, setPlatformConfig] = useState<PlatformPaymentConfig | null>(null);
  const [personalGames, setPersonalGames] = useState<Game[]>([]);
  const [gamesLoaded, setGamesLoaded] = useState(false);
  const [gamesLoadError, setGamesLoadError] = useState("");
  const [offlineConfirmations, setOfflineConfirmations] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [authOpen, setAuthOpen] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [pairing, setPairing] = useState<{ machine: Machine; pairingUrl: string; code: string; expiresAt: string } | null>(null);
  const [pairingNow, setPairingNow] = useState(Date.now());
  const [toast, setToast] = useState("");
  const [busyId, setBusyId] = useState("");
  const [busyGameId, setBusyGameId] = useState("");
  const [priceEditing, setPriceEditing] = useState<string | null>(null);
  const [priceValue, setPriceValue] = useState(20);
  const [stopConfirm, setStopConfirm] = useState<Machine | null>(null);
  const [newMachine, setNewMachine] = useState<NewMachine>({ name: "My Gaming PC", publicHostName: "" });
  const [creating, setCreating] = useState(false);
  const requestRevision = useRef(0);
  const previousUserId = useRef<string | null | undefined>(undefined);
  const latestUserId = useRef(user?.id);
  const setupIntent = useRef({ addPcAfterAuth: false, authenticated: false });
  latestUserId.current = user?.id;

  const refresh = useCallback(async () => {
    const revision = ++requestRevision.current;
    if (!user) { setLoading(false); return; }
    try {
      const result = await loadHostDashboardSections({
        machines: async () => {
          const value = await api<{ machines?: Machine[] }>("/host/machines");
          if (!Array.isArray(value.machines)) throw new Error("The PC list could not be confirmed.");
          return { machines: value.machines };
        },
        earnings: () => api<HostEarnings>("/host/earnings"),
        games: async () => {
          const value = await api<{ games?: Game[] }>("/me/games?includePending=1");
          if (!Array.isArray(value.games)) throw new Error("The game list could not be confirmed.");
          return { games: value.games };
        },
        wallet: () => api<CoinWalletSummary>("/coins/wallet"),
      });
      if (revision !== requestRevision.current) return;
      if (result.machines.status === "loaded") {
        setMachines(result.machines.value.machines);
        setMachinesLoaded(true);
        setMachineLoadError("");
      } else {
        setMachineLoadError(result.machines.error instanceof Error ? result.machines.error.message : "Could not load your PCs.");
      }
      setEarnings(result.earnings.status === "loaded" ? result.earnings.value : null);
      if (result.games.status === "loaded") {
        setPersonalGames(result.games.value.games);
        setGamesLoaded(true);
        setGamesLoadError("");
      } else {
        setGamesLoadError(result.games.error instanceof Error ? result.games.error.message : "Could not load your installed games.");
      }
      setCoinWallet(result.wallet.status === "loaded" ? result.wallet.value : null);
      setError("");
    } catch (cause) { if (revision === requestRevision.current) setError(cause instanceof Error ? cause.message : "Could not load your host dashboard."); }
    finally { if (revision === requestRevision.current) setLoading(false); }
  }, [user]);
  useEffect(() => {
    const nextUserId = user?.id ?? null;
    const oldUserId = previousUserId.current;
    previousUserId.current = nextUserId;
    if (oldUserId !== undefined && oldUserId !== nextUserId) {
      requestRevision.current += 1;
      setMachines([]); setEarnings(null); setPersonalGames([]); setCoinWallet(null); setError(""); setOfflineConfirmations({});
      setMachinesLoaded(false); setMachineLoadError(""); setGamesLoaded(false); setGamesLoadError("");
      setPairing(null); setWalletOpen(false); setRecoveryOpen(false);
      if (!nextUserId) setSetupOpen(false);
      setPriceEditing(null); setStopConfirm(null);
      setNewMachine({ name: "My Gaming PC", publicHostName: "" });
    }
  }, [user?.id]);
  useEffect(() => { void refresh(); const interval = window.setInterval(() => void refresh(), 15000); return () => window.clearInterval(interval); }, [refresh]);
  useEffect(() => { let current = true; void api<PlatformPaymentConfig>("/platform/config").then(config => { if (current && Number.isSafeInteger(config.coinScale) && config.coinScale > 0 && typeof config.coinsEnabled === "boolean") setPlatformConfig(config); }).catch(() => {}); return () => { current = false; }; }, []);
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(""), 4000); return () => window.clearTimeout(timer); }, [toast]);
  useEffect(() => {
    if (!pairing) return;
    setPairingNow(Date.now());
    const timer = window.setInterval(() => setPairingNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pairing?.expiresAt]);

  async function createPairingCode(machine: Machine) {
    setBusyId(machine.id); setError("");
    const ownerId = user?.id;
    try {
      const result = await post<{ pairingUrl: string; expiresAt: string }>(`/host/machines/${encodeURIComponent(machine.id)}/pairing-code`);
      if (!ownerId || ownerId !== latestUserId.current) return;
      const pairingLink = parseHostPairingUrl(result.pairingUrl);
      if (!pairingLink || !Number.isFinite(Date.parse(result.expiresAt)) || Date.parse(result.expiresAt) <= Date.now()) {
        throw new Error("The Host app returned an invalid pairing link. Try creating a new code.");
      }
      setPairing({ machine, ...pairingLink, expiresAt: result.expiresAt });
    } catch (cause) { if (ownerId === latestUserId.current) setError(cause instanceof Error ? cause.message : "Could not create a short-lived pairing code."); }
    finally { setBusyId(""); }
  }

  async function createMachine(event: React.FormEvent) {
    event.preventDefault(); setCreating(true); setError("");
    const ownerId = user?.id;
    try {
      const { publicHostName, ...machineFields } = newMachine;
      const result = await post<{ machine: Machine }>("/host/machines", { ...machineFields, ...(publicHostName.trim() ? { publicHostName: publicHostName.trim() } : {}) });
      if (!ownerId || ownerId !== latestUserId.current) return;
      setSetupOpen(false); await refresh(); await createPairingCode(result.machine);
    } catch (cause) { if (ownerId === latestUserId.current) setError(cause instanceof Error ? cause.message : "Could not register this PC."); }
    finally { setCreating(false); }
  }

  async function updateMachine(machine: Machine, fields: Partial<Machine>, message: string) {
    setBusyId(machine.id); setError("");
    const ownerId = user?.id;
    try {
      await patch(`/host/machines/${machine.id}`, fields);
      if (!ownerId || ownerId !== latestUserId.current) return;
      setToast(message); await refresh();
    } catch (cause) { if (ownerId === latestUserId.current) setError(cause instanceof Error ? cause.message : "Could not update this PC."); }
    finally { setBusyId(""); }
  }

  async function copyPairingCode() {
    if (!pairing) return;
    try { await navigator.clipboard.writeText(pairing.code); setToast("One-time pairing code copied"); }
    catch { setToast("Select and copy the one-time pairing code below"); }
  }

  async function updateGameSharing(game: Game, sharedFree: boolean, offlineConfirmed = false) {
    if (sharedFree && (game.gameplayMode !== "offline" || !offlineConfirmed)) return;
    setBusyGameId(game.id); setError("");
    const ownerId = user?.id;
    try {
      const result = await patch<{ game: Game }>(`/me/games/${game.id}`, sharedFree ? { sharedFree: true, offlinePlayable: true } : { sharedFree: false });
      if (!ownerId || ownerId !== latestUserId.current) return;
      setPersonalGames(current => current.map(item => item.id === game.id ? result.game : item));
      setOfflineConfirmations(current => ({ ...current, [game.id]: false }));
      setToast(sharedFree ? `${game.title} is listed for free community play` : `${game.title} is private again`);
    } catch (cause) { if (ownerId === latestUserId.current) setError(cause instanceof Error ? cause.message : "Could not update game sharing."); }
    finally { setBusyGameId(""); }
  }

  async function updateCommunityPublication(game: Game, communityPublished: boolean, confirmedForListing = false) {
    if (communityPublished && (game.gameplayMode !== "offline" || game.rightsStatus === "revoked" || game.rightsStatus === "blocked" || !confirmedForListing)) return;
    setBusyGameId(game.id); setError("");
    const ownerId = user?.id;
    try {
      const result = await patch<{ game: Game }>(`/me/games/${game.id}`, { communityPublished });
      if (!ownerId || ownerId !== latestUserId.current) return;
      setPersonalGames(current => current.map(item => item.id === game.id ? result.game : item));
      setOfflineConfirmations(current => ({ ...current, [game.id]: false }));
      setToast(communityPublished ? `${game.title} is published for community play` : `${game.title} is private again`);
    } catch (cause) { if (ownerId === latestUserId.current) setError(cause instanceof Error ? cause.message : "Could not update community publication."); }
    finally { setBusyGameId(""); }
  }

  async function confirmOfflineGame(game: Game) {
    if (game.gameplayMode !== "unknown" || !offlineConfirmations[game.id]) return;
    setBusyGameId(game.id); setError("");
    const ownerId = user?.id;
    try {
      const result = await patch<{ game: Game }>(`/me/games/${game.id}`, { offlinePlayable: true });
      if (!ownerId || ownerId !== latestUserId.current) return;
      setPersonalGames(current => current.map(item => item.id === game.id ? result.game : item));
      setOfflineConfirmations(current => ({ ...current, [game.id]: false }));
      setToast(`${game.title} is confirmed for offline play`);
    } catch (cause) { if (ownerId === latestUserId.current) setError(cause instanceof Error ? cause.message : "Could not confirm this game."); }
    finally { setBusyGameId(""); }
  }

  function beginAddPc() {
    const result = beginHostSetupIntent(Boolean(user));
    setupIntent.current = result.intent;
    if (result.openSetup) setSetupOpen(true);
    if (result.openAuth) setAuthOpen(true);
  }

  function onHostAuthSuccess() {
    setupIntent.current = markHostSetupAuthenticated(setupIntent.current);
    setLoading(true);
    void refresh();
  }

  function closeHostAuth() {
    setAuthOpen(false);
    const result = finishHostSetupAuth(setupIntent.current);
    setupIntent.current = result.intent;
    if (result.openSetup) setSetupOpen(true);
  }

  const exeDownloadUrl = HOST_AGENT_SETUP_URL;
  const onlineCount = machines.filter(machine => machine.online && machine.hostingEnabled).length;
  const activeSessions = machines.filter(machine => machine.currentSession);
  const launchFree = platformConfig?.freePlayEnabled === true;
  const pairingUiState = pairing ? hostPairingUiState(pairing.expiresAt, pairingNow) : null;

  return <>
      <div className="site-wrap host-page"><header className="site-header"><Link href="/" className="brand"><span className="brand-mark"><Gamepad2 size={21}/></span><span>P2Playr</span></Link><nav><Link href="/">Offline games</Link><Link href="/host" className="nav-active">Host a PC</Link></nav><div className="header-right"><Link href="/" className="host-back"><ArrowLeft size={16}/> Browse offline games</Link>{user ? <>{!launchFree && <button className="button button-outline" onClick={() => setWalletOpen(true)}><Coins size={16}/> Wallet</button>}<button className="icon-button" onClick={() => setRecoveryOpen(true)} aria-label="Account recovery code" title="Account recovery code"><KeyRound size={17}/></button><button className="account-button" onClick={() => void logout()}><UserRound size={16}/>{user.name.split(" ")[0]} · Sign out</button></> : <button className="button button-outline sign-in" onClick={() => setAuthOpen(true)}>Sign in <ArrowRight size={16}/></button>}</div></header>

      <main className="host-main"><section className="host-hero"><div><span className="eyebrow"><span className="eyebrow-line"/> OFFLINE PC GAME HOSTING</span><h1>Host offline PC<br/><em>games from home.</em></h1><p>Download P2Playr Host for Windows, connect your account, then choose, test, and publish compatible offline games. Community play is free during launch.</p><div className="host-hero-actions"><a className="button button-primary" href={exeDownloadUrl} download><Download size={17}/> Download Windows Host (.exe)</a><button className="button button-outline" onClick={beginAddPc}><Plus size={18}/> Add and connect a PC</button></div></div><div className="host-hero-art" aria-hidden="true"><div className="host-art-ring"/><div className="host-art-tower"><div className="tower-light"/><div className="tower-vent"/><div className="tower-vent"/><div className="tower-vent"/></div><div className="host-art-badge"><span className="live-dot"/> YOUR MACHINE. YOUR RULES.</div></div></section>
      <section className="host-setup-steps surface"><div className="host-setup-heading"><span className="eyebrow">GET STARTED</span><h2>Four simple steps to host.</h2></div><div className="host-setup-grid"><div><span>1</span><strong>Download and install</strong><p>Install P2Playr Host on your Windows gaming PC.</p></div><div><span>2</span><strong>Sign in and connect</strong><p>Add your PC on this site, then open the connection prompt.</p></div><div><span>3</span><strong>Choose and test a game</strong><p>Import an installed game in Host and make sure it runs.</p></div><div><span>4</span><strong>Publish when ready</strong><p>Share compatible offline games with the community.</p></div></div><a href={exeDownloadUrl} download className="host-steps-download"><Download size={15}/> Download the Windows Host app</a></section>
      <section className="host-session-note surface"><strong>During a play session, the game uses your active Windows desktop.</strong><span>The player’s controls and your local controls reach the same game, so keep the PC available while someone plays. The Host app can run in the background, but there isn’t a separate desktop for the game.</span></section>

      {!user && !authLoading ? <section className="host-gate surface"><div className="gate-icon"><ShieldCheck size={28}/></div><h2>Sign in to manage your PC</h2><p>Use one account to connect your PC, choose games, and control when hosting is on.</p><button className="button button-primary" onClick={() => setAuthOpen(true)}>Sign in or create an account <ArrowRight size={17}/></button></section> : <>
        <section className="dashboard-heading"><div><span className="eyebrow">YOUR DASHBOARD</span><h2>My gaming PCs</h2><p>Stay in control of every session.</p></div><button className="button button-outline" onClick={() => void refresh()}><RefreshCw size={16}/> Refresh</button></section>
        {error && <div className="inline-error dashboard-error" role="alert">{error}</div>}
        {loading ? <div className="dashboard-skeleton surface"/> : <>
          <div className="host-stats"><div className="host-stat surface"><span><MonitorPlay size={18}/> MACHINES</span><strong>{machinesLoaded ? machines.length : "—"}</strong><small>{machinesLoaded ? `${onlineCount} hosting now` : machineLoadError ? "Could not load PCs" : "Loading PCs…"}</small></div><div className="host-stat surface"><span><Radio size={18}/> LIVE SESSIONS</span><strong>{activeSessions.length}</strong><small>{activeSessions.length ? "Players are connected" : "No one playing right now"}</small></div><div className="host-stat surface"><span><Coins size={18}/> {launchFree ? "EARNINGS NOW" : "COINS EARNED"}</span><strong>{launchFree ? "0" : earnings ? coinRate(earnings.totalCoinUnits, earnings.coinScale).replace(" coins", "") : coinWallet ? coinRate(coinWallet.earnedCoinUnits, coinWallet.coinScale).replace(" coins", "") : "—"}</strong><small>{launchFree ? "May begin when payments launch" : coinWallet ? `Balance ${coinRate(coinWallet.balanceCoinUnits, coinWallet.coinScale)}` : "Wallet unavailable"}</small></div></div>
          {machinesLoaded && machineLoadError && <div className="dashboard-error picker-summary" role="alert"><span>Could not refresh your PCs: {machineLoadError}</span><button className="button button-outline" onClick={() => void refresh()} disabled={loading}>Retry PCs</button></div>}
          {!machinesLoaded ? <div className="catalog-empty surface">{machineLoadError ? <><h3>Your PCs could not be loaded</h3><p>We can’t tell whether you already have a PC connected.</p><button className="button button-secondary" onClick={() => void refresh()} disabled={loading}>Retry</button></> : <div className="dashboard-skeleton"/>}</div> : machines.length === 0 ? <div className="machines-empty surface"><div className="gate-icon"><Laptop2 size={28}/></div><h3>Let’s get your PC ready.</h3><p>Open the Host app, connect your account, then choose, test, and publish a compatible offline game.</p><button className="button button-primary" onClick={beginAddPc}>Add and connect your PC <ArrowRight size={17}/></button></div> : <div className="machine-list">{machines.map(machine => <section className="machine-card surface" key={machine.id}>
            <div className="machine-card-top"><div className="machine-name"><div className="machine-icon"><MonitorPlay size={23}/></div><div><h3>{machine.name}</h3><span className="machine-public-name">Public host name: {machine.publicHostName || "Community host"}</span><span className={`machine-status ${machine.online && machine.hostingEnabled ? "online" : "offline"}`}><span/>{machine.online ? machine.hostingEnabled ? "Online · hosting" : "Online · paused" : "Agent offline"}</span></div></div><span className="machine-gpu">{machine.gpu}</span></div>
            <div className="machine-details"><div><span>{launchFree ? "CURRENT RATE" : "BASE RATE"}</span><strong>{launchFree ? "Free" : coinRate(machine.baseRateCoinUnitsPerHour, platformConfig?.coinScale ?? 100)}<em>{launchFree ? " during launch" : "/hr"}</em></strong>{!launchFree && <button onClick={() => { setPriceEditing(machine.id); setPriceValue(machine.baseRateCoinUnitsPerHour / (platformConfig?.coinScale ?? 100)); }}>Edit rate <ArrowRight size={13}/></button>}</div><div><span>CONNECTION</span><strong><Signal size={19}/>{machine.online ? "Ready" : "Offline"}</strong><small>{machine.bandwidthMbps ? `${machine.bandwidthMbps} Mbps upload` : "Agent reports connection"}</small></div><div><span>RELIABILITY SCORE</span><strong>{machine.reliability === undefined ? "New host" : `${Math.round(machine.reliability)}/100`}</strong><small>Based on session history</small></div></div>
            <div className="machine-market"><span><Radio size={15}/> {machine.marketActivePlayers || 0} players active in your games</span><span><TrendingUp size={15}/> {launchFree ? "Potential host share: 0 coins/hr during launch" : `Potential host share: ${coinRate(machine.potentialHostEarningsCoinUnitsPerHour || 0, platformConfig?.coinScale ?? 100)}/hr estimate`}</span></div>
            {machine.currentSession && <div className="current-session"><div><span className="live-dot"/><strong>Current session</strong><span>{machine.currentSession.gameTitle || "Game in progress"}</span></div><span>Started {dateLabel(machine.currentSession.startedAt)}</span></div>}
            <div className="machine-actions"><div><ShieldCheck size={16}/><span>Only games you publish to the community can be booked by other players. Unpublished games stay private.</span></div><div className="machine-action-buttons"><button className="button button-outline" disabled={busyId === machine.id} onClick={() => void createPairingCode(machine)}>{busyId === machine.id ? "Creating code…" : "Connect Host app"}</button>{machine.hostingEnabled ? <button className="button button-danger" disabled={busyId === machine.id} onClick={() => setStopConfirm(machine)}><Power size={17}/> STOP HOSTING</button> : <button className="button button-primary" disabled={busyId === machine.id || !machine.online} onClick={() => void updateMachine(machine, { hostingEnabled: true }, "Hosting enabled") }><Power size={17}/> Start hosting</button>}</div></div>
          </section>)}</div>}
          <section className="earnings-section" id="earnings"><div className="section-heading"><div><span className="eyebrow">YOUR HOSTING</span><h2>{launchFree ? "Host earnings" : "Coin earnings"}</h2><p>{launchFree ? "Community games are free during launch, so hosting earns 0 coins right now. Host earnings may begin when payments launch." : "Earn coins when players use your idle PC. Spend earned coins on your own play or transfer them."}</p></div></div>
            <div className="earnings-table surface">
              {earnings?.coinEarnings.length ? earnings.coinEarnings.slice(0, 12).map(item => <div className="earnings-row" key={item.sessionId} style={{ gridTemplateColumns: "1fr auto" }}><span><strong>{machines.find(machine => machine.id === item.machineId)?.name || "Hosted game session"}</strong><small style={{ display: "block" }}>{dateLabel(item.createdAt)} · {item.status.replaceAll("_", " ")}</small></span><strong><Coins size={14}/> {coinRate(item.amountCoinUnits, item.coinScale)}</strong></div>) : <div className="earnings-empty">{launchFree ? earnings ? "No community coins are earned during launch. Host earnings may begin when payments launch." : "Host earnings are temporarily unavailable." : earnings ? "Your hosted session earnings will appear here." : "Coin earnings are temporarily unavailable."}</div>}
            </div>
            {earnings?.legacyCashEarnings.length ? <><div className="section-heading" style={{ padding: "22px 0 10px" }}><div><h3>Historical cash records (INR)</h3><p>These records retain the currency recorded when those sessions took place.</p></div></div><div className="earnings-table surface">{earnings.legacyCashEarnings.slice(0, 12).map(item => <div className="earnings-row" key={`legacy-${item.sessionId}`} style={{ gridTemplateColumns: "1fr auto" }}><span><strong>{machines.find(machine => machine.id === item.machineId)?.name || "Hosted game session"}</strong><small style={{ display: "block" }}>{dateLabel(item.createdAt)} · Historical INR · {item.status.replaceAll("_", " ")}</small></span><strong>{legacyRupees(item.amountPaise, 2)}</strong></div>)}</div></> : null}
          </section>
          <section className="earnings-section" id="personal-games"><div className="section-heading"><div><span className="eyebrow">YOUR PC GAMES</span><h2>Installed games</h2><p>Choose an installed game in the Host app, add it privately, then test it. You can share compatible offline games you have permission to stream; public PC access and game visibility are separate.</p></div></div>
            <div className="surface" style={{ padding: 24 }}>
              {gamesLoadError && <div className="picker-summary" role="alert"><span>Could not load your installed games: {gamesLoadError}</span><button className="button button-outline" type="button" onClick={() => void refresh()} disabled={loading}>Retry games</button></div>}
              {!gamesLoaded ? <p className="muted">{gamesLoadError ? "Your game list is unavailable until it loads." : "Loading your installed games…"}</p> : personalGames.length > 0 ? personalGames.map(game => {
                const needsOfflineConfirmation = game.gameplayMode === "unknown";
                const confirmedForListing = offlineConfirmations[game.id] === true;
                const publicationBlocked = game.rightsStatus === "revoked" || game.rightsStatus === "blocked";
                return <div key={game.id} className="personal-game-row">
                  <strong>{game.title}</strong>
                  <small className="field-hint" style={{ display: "block", marginTop: 8 }}>{needsOfflineConfirmation ? "Needs offline play confirmation" : game.availableHosts ? "Ready to play" : "Private on your PC"}</small>
                  {needsOfflineConfirmation ? <>
                    <label className="offline-confirmation"><input type="checkbox" checked={confirmedForListing} onChange={event => setOfflineConfirmations(current => ({ ...current, [game.id]: event.target.checked }))}/><span>I confirm this game can be played without mandatory online game servers.</span></label>
                    <button className="button button-secondary" type="button" disabled={busyGameId === game.id || !confirmedForListing} onClick={() => void confirmOfflineGame(game)}>{busyGameId === game.id ? "Saving…" : "Confirm offline play"}</button>
                  </> : game.gameplayMode === "offline" ? <>
                    {(!game.sharedFree || !game.communityPublished) && <label className="offline-confirmation"><input type="checkbox" checked={confirmedForListing} onChange={event => setOfflineConfirmations(current => ({ ...current, [game.id]: event.target.checked }))}/><span>I confirm this game runs without mandatory online servers. It uses this PC’s active Windows desktop and signed-in game account, so I’ll host only while the PC is idle.</span></label>}
                    <div className="personal-game-sharing"><span>{game.communityPublished ? publicationBlocked ? "Unavailable · rights review" : launchFree ? "Published · free during launch" : "Published · earn coins from community play" : "Private · only you can see it"}</span><button className={`button ${game.communityPublished ? "button-outline" : "button-secondary"}`} type="button" disabled={busyGameId === game.id || (!game.communityPublished && (!confirmedForListing || publicationBlocked))} onClick={() => void updateCommunityPublication(game, !game.communityPublished, confirmedForListing)}>{busyGameId === game.id ? "Saving…" : game.communityPublished ? "Make private" : "Publish to community"}</button></div>
                    {!game.communityPublished && publicationBlocked && <small className="field-hint">This title isn’t available for community listings.</small>}
                    {!game.communityPublished ? <div className="personal-game-sharing"><span>{game.sharedFree ? "Shared for free" : "Free sharing is off"}</span><button className={`button ${game.sharedFree ? "button-outline" : "button-secondary"}`} type="button" disabled={busyGameId === game.id || (!game.sharedFree && !confirmedForListing)} onClick={() => void updateGameSharing(game, !game.sharedFree, confirmedForListing)}>{busyGameId === game.id ? "Saving…" : game.sharedFree ? "Stop free sharing" : "Share free with everyone"}</button></div> : game.sharedFree ? <small className="field-hint">{launchFree ? "Community play is free during launch; making this game private restores its earlier free-sharing setting." : "This listing uses coins while published; making it private restores your earlier free-sharing setting."}</small> : null}
                    <small className="field-hint">Share only games you have permission to stream. Public sharing remains subject to rights review.</small>
                  </> : <small className="field-hint">Offline play status could not be confirmed, so this game can’t be shared.</small>}
                </div>;
              }) : <p className="muted">Your private game list appears here after you add a game in the Host app.</p>}
              <p className="muted">Game files and paths stay on this PC. Discovery does not guarantee every title is compatible.</p>
              <p className="muted">Steam or EA may ask you to sign in the first time a game runs. Optional account features may still need sign-in; games that require online game servers cannot be played here.</p>
            </div></section>
        </>}
      </>}
      </main><footer className="site-footer"><Link href="/" className="brand"><span className="brand-mark"><Gamepad2 size={18}/></span><span>P2Playr</span></Link><span>Your gaming PC. Your rules.</span><Link href="/">Browse offline games <ArrowRight size={14}/></Link></footer>
    </div>
    {authOpen && <AuthModal onClose={closeHostAuth} onSuccess={onHostAuthSuccess}/>}
    {walletOpen && <WalletModal onClose={() => setWalletOpen(false)}/>}
    {recoveryOpen && <RecoveryCodeModal onClose={() => setRecoveryOpen(false)}/>}
    {setupOpen && <div className="modal-backdrop" onMouseDown={() => setSetupOpen(false)}><section className="setup-modal surface" role="dialog" aria-modal="true" aria-label="Add a gaming PC" onMouseDown={event => event.stopPropagation()}><div className="modal-heading"><div><span className="eyebrow">ADD YOUR PC</span><h2>Name this gaming PC</h2><p>The Host app detects its hardware after you connect it.</p></div><button className="icon-button" onClick={() => setSetupOpen(false)}><X size={21}/></button></div><form onSubmit={event => void createMachine(event)} className="setup-form"><label>PC name<input required maxLength={100} value={newMachine.name} onChange={event => setNewMachine(current => ({ ...current, name: event.target.value }))} placeholder="My Gaming PC"/></label><label>Public host name <span className="optional">Optional</span><input maxLength={60} value={newMachine.publicHostName} onChange={event => setNewMachine(current => ({ ...current, publicHostName: event.target.value }))} placeholder="Shown to players — e.g. Campus Gamer"/><span className="field-hint">Leave blank to use a private alias. Your email stays private.</span></label>{error && <div className="inline-error">{error}</div>}<button className="button button-primary full" disabled={creating}>{creating ? "Adding your PC…" : "Create PC and connect Host app"}<ArrowRight size={17}/></button></form></section></div>}
    {pairing && <div className="modal-backdrop"><section className="pairing-modal surface" role="dialog" aria-modal="true" aria-label="Connect Host app">
      <div className="pairing-success"><Check size={25}/></div>
      <span className="eyebrow">CONNECT {pairing.machine.name.toUpperCase()}</span>
      <h2>Connect your gaming PC.</h2>
      <p>{pairingExpiryDescription(pairing.expiresAt, pairingNow)} Your account is already signed in on this site.</p>
      <a href={HOST_AGENT_SETUP_URL} download className="button button-outline full"><Download size={17}/> Download Windows Host (.exe)</a>
      {pairingUiState?.canOpenHost ? <><a href={pairing.pairingUrl} className="button button-primary full"><MonitorPlay size={17}/> Open Host app and connect</a><div className="token-box"><span>OR ENTER THIS ONE-TIME CODE IN THE APP</span><code>{pairing.code}</code><button onClick={() => void copyPairingCode()}><Copy size={16}/> Copy code</button></div></> : <div className="picker-summary" role="status">Create a new code to connect the Host app.</div>}
      <div className="pairing-steps"><div><span>1</span><p>Install and open P2Playr Host on this Windows PC.</p></div><div><span>2</span><p>{pairingUiState?.canOpenHost ? <>Use <strong>Open Host app and connect</strong>, or enter the code above.</> : <>Create a new code to connect the Host app.</>}</p></div><div><span>3</span><p>Choose an installed game, test it, then publish it when you’re ready.</p></div></div>
      <div className="pairing-note"><strong>Compatibility and privacy</strong><span>Use a Windows 11 PC with NVIDIA graphics. Host only games that run without required online game servers and that you have permission to stream.</span><span>The player shares your active Windows desktop and game account during play. Close personal files first and keep the PC available while someone is connected.</span></div>
      <button className="text-switch" onClick={() => void createPairingCode(pairing.machine)}>Create a new pairing code</button><button className="text-switch" onClick={() => setPairing(null)}>Done · Go to dashboard</button>
    </section></div>}
    {priceEditing && <div className="modal-backdrop" onMouseDown={() => setPriceEditing(null)}><div className="price-dialog surface" onMouseDown={event => event.stopPropagation()}><button className="icon-button modal-close" onClick={() => setPriceEditing(null)}><X size={18}/></button><span className="eyebrow">HOST PRICING</span><h2>Set your base rate</h2><p>The final coin rate also reflects the game value and live demand, shown before each session.</p><label>Coins per hour<input type="number" min="10" max="50" step="1" value={priceValue} onChange={event => setPriceValue(Number(event.target.value))}/></label><span className="field-hint">Choose a base rate from 10 to 50 coins per hour.</span><button className="button button-primary full" disabled={priceValue < 10 || priceValue > 50} onClick={() => { const machine = machines.find(item => item.id === priceEditing); if (machine) void updateMachine(machine, { baseRateCoinUnitsPerHour: Math.round(priceValue * (platformConfig?.coinScale ?? 100)) }, "Base rate updated"); setPriceEditing(null); }}>Save rate</button></div></div>}
    {stopConfirm && <div className="modal-backdrop"><div className="exit-dialog surface"><Power size={26}/><h2>Stop hosting now?</h2><p>{stopConfirm.currentSession ? "The current player's session will end immediately." : "Your PC will disappear from available host choices."}</p><div><button className="button button-ghost" onClick={() => setStopConfirm(null)}>Keep hosting</button><button className="button button-danger" onClick={() => { void updateMachine(stopConfirm, { hostingEnabled: false }, "Hosting stopped"); setStopConfirm(null); }}>Stop hosting</button></div></div></div>}
    {toast && <div className="toast"><Check size={17}/>{toast}</div>}
  </>;
}
