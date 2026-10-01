"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight, Check, ChevronDown, CircleHelp, Clock3, Coins, Copy, Download, Gamepad2, KeyRound, Laptop2, MonitorPlay, Plus, Power, Radio, RefreshCw, ShieldCheck, Signal, TrendingUp, UserRound, Wifi, X, Zap } from "lucide-react";
import { api, patch, post, rupees, type Game, type Machine } from "@/lib/api";
import { AuthModal } from "@/components/AuthModal";
import { useAuth } from "@/components/AuthProvider";
import { WalletModal } from "@/components/WalletModal";
import { RecoveryCodeModal } from "@/components/RecoveryCodeModal";
import type { PlatformPaymentConfig } from "@/lib/checkoutOptions";

type Earnings = { totalPaise: number; earnings: Array<{ sessionId: string; machineId: string; amountPaise: number; status: string; createdAt: string }> };
type CoinWalletSummary = { balanceUnits: number; totalEarnedUnits: number; scale: number };
type NewMachine = { name: string; publicHostName: string; gpu: string; basePricePerHourPaise: number };

const HOST_AGENT_FILENAME = "P2PlayrHost.exe";
const HOST_AGENT_URL = `/downloads/${HOST_AGENT_FILENAME}`;
const HOST_AGENT_SETUP_URL = "/downloads/P2PlayrHostSetup.exe";

function dateLabel(value?: string) { return value ? new Date(value).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—"; }
function coinRate(paise: number, scale: number) { return `${((Math.ceil(paise * scale / 100)) / scale).toLocaleString(undefined, { maximumFractionDigits: 2 })} coins`; }

export default function HostPage() {
  const { user, loading: authLoading, logout } = useAuth();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [earnings, setEarnings] = useState<Earnings | null>(null);
  const [coinWallet, setCoinWallet] = useState<CoinWalletSummary | null>(null);
  const [platformConfig, setPlatformConfig] = useState<PlatformPaymentConfig | null>(null);
  const [personalGames, setPersonalGames] = useState<Game[]>([]);
  const [personalTitle, setPersonalTitle] = useState("");
  const [addingPersonalGame, setAddingPersonalGame] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [authOpen, setAuthOpen] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [pairing, setPairing] = useState<{ token: string; machine: Machine } | null>(null);
  const [toast, setToast] = useState("");
  const [busyId, setBusyId] = useState("");
  const [busyGameId, setBusyGameId] = useState("");
  const [priceEditing, setPriceEditing] = useState<string | null>(null);
  const [priceValue, setPriceValue] = useState(25);
  const [stopConfirm, setStopConfirm] = useState<Machine | null>(null);
  const [newMachine, setNewMachine] = useState<NewMachine>({ name: "My Gaming PC", publicHostName: "", gpu: "", basePricePerHourPaise: 2500 });
  const [creating, setCreating] = useState(false);
  const requestRevision = useRef(0);
  const previousUserId = useRef<string | null | undefined>(undefined);
  const latestUserId = useRef(user?.id);
  latestUserId.current = user?.id;

  const refresh = useCallback(async () => {
    const revision = ++requestRevision.current;
    if (!user) { setLoading(false); return; }
    try {
      const [machineResult, earningResult, personalResult, walletResult] = await Promise.all([
        api<{ machines: Machine[] }>("/host/machines"),
        api<Earnings>("/host/earnings").catch(() => null),
        api<{ games: Game[] }>("/me/games"),
        api<CoinWalletSummary>("/coins/wallet").catch(() => null),
      ]);
      if (revision !== requestRevision.current) return;
      setMachines(machineResult.machines);
      setEarnings(earningResult);
      setPersonalGames(personalResult.games);
      setCoinWallet(walletResult);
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
      setMachines([]); setEarnings(null); setPersonalGames([]); setCoinWallet(null); setError("");
      setPairing(null); setWalletOpen(false); setRecoveryOpen(false); setSetupOpen(false); setPersonalTitle("");
      setPriceEditing(null); setStopConfirm(null);
      setNewMachine({ name: "My Gaming PC", publicHostName: "", gpu: "", basePricePerHourPaise: 2500 });
    }
  }, [user?.id]);
  useEffect(() => { void refresh(); const interval = window.setInterval(() => void refresh(), 15000); return () => window.clearInterval(interval); }, [refresh]);
  useEffect(() => { let current = true; void api<PlatformPaymentConfig>("/platform/config").then(config => { if (current && Number.isSafeInteger(config.coinScale) && config.coinScale > 0 && typeof config.cashCheckoutEnabled === "boolean") setPlatformConfig(config); }).catch(() => {}); return () => { current = false; }; }, []);
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(""), 4000); return () => window.clearTimeout(timer); }, [toast]);

  async function createMachine(event: React.FormEvent) {
    event.preventDefault(); setCreating(true); setError("");
    const ownerId = user?.id;
    try {
      const { publicHostName, ...machineFields } = newMachine;
      const result = await post<{ machine: Machine; agentToken: string }>("/host/machines", { ...machineFields, ...(publicHostName.trim() ? { publicHostName: publicHostName.trim() } : {}) });
      if (!ownerId || ownerId !== latestUserId.current) return;
      setPairing({ machine: result.machine, token: result.agentToken });
      setSetupOpen(false); await refresh();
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

  const pairingDetails = pairing ? `Machine ID: ${pairing.machine.id}\nOne-time token: ${pairing.token}` : "";

  async function copyPairingDetails() {
    try { await navigator.clipboard.writeText(pairingDetails); setToast("Pairing details copied"); }
    catch { setToast("Select and copy the pairing details below"); }
  }

  async function rotateToken(machine: Machine) {
    setBusyId(machine.id); setError("");
    const ownerId = user?.id;
    try {
      const result = await post<{ agentToken: string }>(`/host/machines/${machine.id}/agent-token/rotate`);
      if (!ownerId || ownerId !== latestUserId.current) return;
      setPairing({ machine, token: result.agentToken });
    } catch (cause) { if (ownerId === latestUserId.current) setError(cause instanceof Error ? cause.message : "Could not create a new pairing token."); }
    finally { setBusyId(""); }
  }

  async function addPersonalGame(event: React.FormEvent) {
    event.preventDefault(); setAddingPersonalGame(true); setError("");
    const ownerId = user?.id;
    try {
      await post("/me/games", { title: personalTitle.trim() });
      if (!ownerId || ownerId !== latestUserId.current) return;
      setPersonalTitle(""); setToast("Private game entry created. Register its catalog ID in the Host app."); await refresh();
    } catch (cause) { if (ownerId === latestUserId.current) setError(cause instanceof Error ? cause.message : "Could not add this game."); }
    finally { setAddingPersonalGame(false); }
  }

  async function updateGameSharing(game: Game, sharedFree: boolean) {
    setBusyGameId(game.id); setError("");
    const ownerId = user?.id;
    try {
      const result = await patch<{ game: Game }>(`/me/games/${game.id}`, { sharedFree });
      if (!ownerId || ownerId !== latestUserId.current) return;
      setPersonalGames(current => current.map(item => item.id === game.id ? result.game : item));
      setToast(sharedFree ? `${game.title} is listed for free community play` : `${game.title} is private again`);
    } catch (cause) { if (ownerId === latestUserId.current) setError(cause instanceof Error ? cause.message : "Could not update game sharing."); }
    finally { setBusyGameId(""); }
  }

  async function copyGameId(game: Game) {
    try { await navigator.clipboard.writeText(game.id); setToast("Catalog game ID copied"); }
    catch { setToast("Select and copy the catalog game ID"); }
  }

  const downloadUrl = HOST_AGENT_URL;
  const exeDownloadUrl = HOST_AGENT_SETUP_URL;
  const onlineCount = machines.filter(machine => machine.online && machine.hostingEnabled).length;
  const activeSessions = machines.filter(machine => machine.currentSession);

  return <>
    <div className="site-wrap host-page"><header className="site-header"><Link href="/" className="brand"><span className="brand-mark"><Gamepad2 size={21}/></span><span>P2Playr</span></Link><nav><Link href="/">Explore</Link><Link href="/host" className="nav-active">Host a PC</Link></nav><div className="header-right"><Link href="/" className="host-back"><ArrowLeft size={16}/> Back to games</Link>{user ? <><button className="button button-outline" onClick={() => setWalletOpen(true)}><Coins size={16}/> Wallet</button><button className="icon-button" onClick={() => setRecoveryOpen(true)} aria-label="Account recovery code" title="Account recovery code"><KeyRound size={17}/></button><button className="account-button" onClick={() => void logout()}><UserRound size={16}/>{user.name.split(" ")[0]} · Sign out</button></> : <button className="button button-outline sign-in" onClick={() => setAuthOpen(true)}>Sign in <ArrowRight size={16}/></button>}</div></header>

      <main className="host-main"><section className="host-hero"><div><span className="eyebrow"><span className="eyebrow-line"/> THE HOST SIDE</span><h1>Your PC works<br/><em>when you don’t.</em></h1><p>Share approved games from your Windows gaming PC. You choose when it’s online, what players can access, and your hourly rate.</p><div className="host-hero-actions"><button className="button button-primary" onClick={() => user ? setSetupOpen(true) : setAuthOpen(true)}><Plus size={18}/> Add a gaming PC</button><a className="button button-outline" href={exeDownloadUrl} download><Download size={17}/> Install Host Agent</a></div></div><div className="host-hero-art" aria-hidden="true"><div className="host-art-ring"/><div className="host-art-tower"><div className="tower-light"/><div className="tower-vent"/><div className="tower-vent"/><div className="tower-vent"/></div><div className="host-art-badge"><span className="live-dot"/> YOUR MACHINE. YOUR RULES.</div></div></section>

      {!user && !authLoading ? <section className="host-gate surface"><div className="gate-icon"><ShieldCheck size={28}/></div><h2>Sign in to manage your PC</h2><p>Your dashboard keeps availability, pricing, active sessions, and earnings in one place.</p><button className="button button-primary" onClick={() => setAuthOpen(true)}>Sign in or create an account <ArrowRight size={17}/></button></section> : <>
        <section className="dashboard-heading"><div><span className="eyebrow">YOUR DASHBOARD</span><h2>My gaming PCs</h2><p>Stay in control of every session.</p></div><button className="button button-outline" onClick={() => void refresh()}><RefreshCw size={16}/> Refresh</button></section>
        {error && <div className="inline-error dashboard-error" role="alert">{error}</div>}
        {loading ? <div className="dashboard-skeleton surface"/> : <>
          <div className="host-stats"><div className="host-stat surface"><span><MonitorPlay size={18}/> MACHINES</span><strong>{machines.length}</strong><small>{onlineCount} hosting now</small></div><div className="host-stat surface"><span><Radio size={18}/> LIVE SESSIONS</span><strong>{activeSessions.length}</strong><small>{activeSessions.length ? "Players are connected" : "No one playing right now"}</small></div><div className="host-stat surface"><span><Coins size={18}/> COINS RECEIVED</span><strong>{coinWallet ? (coinWallet.totalEarnedUnits / coinWallet.scale).toLocaleString(undefined, { maximumFractionDigits: 2 }) : "—"}</strong><small>{coinWallet ? `Balance ${(coinWallet.balanceUnits / coinWallet.scale).toLocaleString(undefined, { maximumFractionDigits: 2 })}` : "Wallet unavailable"}</small></div></div>
          {machines.length === 0 ? <div className="machines-empty surface"><div className="gate-icon"><Laptop2 size={28}/></div><h3>Let’s get your PC ready.</h3><p>Add your Windows gaming PC, pair the Host Agent, then choose a game to share. Your PC stays under your control.</p><button className="button button-primary" onClick={() => setSetupOpen(true)}>Add your first PC <ArrowRight size={17}/></button></div> : <div className="machine-list">{machines.map(machine => <section className="machine-card surface" key={machine.id}>
            <div className="machine-card-top"><div className="machine-name"><div className="machine-icon"><MonitorPlay size={23}/></div><div><h3>{machine.name}</h3><span className="machine-public-name">Public host name: {machine.publicHostName || "Community host"}</span><span className={`machine-status ${machine.online && machine.hostingEnabled ? "online" : "offline"}`}><span/>{machine.online ? machine.hostingEnabled ? "Online · hosting" : "Online · paused" : "Agent offline"}</span></div></div><span className="machine-gpu">{machine.gpu}</span></div>
            <div className="machine-details"><div><span>HOURLY RATE</span><strong>{platformConfig?.cashCheckoutEnabled ? rupees(machine.basePricePerHourPaise) : coinRate(machine.basePricePerHourPaise, platformConfig?.coinScale ?? 100)}<em>/hr</em></strong><button onClick={() => { setPriceEditing(machine.id); setPriceValue(machine.basePricePerHourPaise / 100); }}>Edit rate <ArrowRight size={13}/></button></div><div><span>CONNECTION</span><strong><Signal size={19}/>{machine.online ? "Ready" : "Offline"}</strong><small>{machine.bandwidthMbps ? `${machine.bandwidthMbps} Mbps upload` : "Agent reports connection"}</small></div><div><span>RELIABILITY SCORE</span><strong>{machine.reliability === undefined ? "New host" : `${Math.round(machine.reliability)}/100`}</strong><small>Based on session history</small></div><div><span>FIAT EARNED</span><strong>{machine.earningsPaise === undefined ? "—" : rupees(machine.earningsPaise, 2)}</strong><small>Paid sessions on this PC</small></div></div>
            <div className="machine-market"><span><Radio size={15}/> {machine.marketActivePlayers || 0} players active in your games</span><span><TrendingUp size={15}/> Potential earnings: {platformConfig?.cashCheckoutEnabled ? rupees(machine.potentialHostEarningsPerHourPaise || 0) : coinRate(machine.potentialHostEarningsPerHourPaise || 0, platformConfig?.coinScale ?? 100)}/hr</span></div>
            {machine.currentSession && <div className="current-session"><div><span className="live-dot"/><strong>Current session</strong><span>{machine.currentSession.gameTitle || "Game in progress"}</span></div><span>Started {dateLabel(machine.currentSession.startedAt)}</span></div>}
            <div className="machine-actions"><div><ShieldCheck size={16}/><span>{machine.personalOnly ? "Private PC: only your account can start games here." : "Only games approved in your Host Agent can be launched."}</span></div><div className="machine-action-buttons"><button className="button button-outline" disabled={busyId === machine.id || Boolean(machine.currentSession)} onClick={() => void updateMachine(machine, { personalOnly: !machine.personalOnly }, machine.personalOnly ? "Public listing enabled" : "PC set to private play")}>{machine.personalOnly ? "Make PC public" : "Make PC private"}</button>{!machine.online && <button className="button button-outline" disabled={busyId === machine.id} onClick={() => void rotateToken(machine)}>Pair agent</button>}{machine.hostingEnabled ? <button className="button button-danger" disabled={busyId === machine.id} onClick={() => setStopConfirm(machine)}><Power size={17}/> STOP HOSTING</button> : <button className="button button-primary" disabled={busyId === machine.id || !machine.online} onClick={() => void updateMachine(machine, { hostingEnabled: true }, "Hosting enabled") }><Power size={17}/> Start hosting</button>}</div></div>
          </section>)}</div>}
          <section className="earnings-section" id="personal-games"><div className="section-heading"><div><span className="eyebrow">YOUR PC GAMES</span><h2>My PC games</h2><p>Keep a game private or list it for free community play. Your PC must be online to host it.</p></div><Link href="/#my-pc" className="button button-outline">Open my games <ArrowRight size={16}/></Link></div>
            <div className="surface" style={{ padding: 24 }}><form className="setup-form" onSubmit={event => void addPersonalGame(event)}><label>Game name<input required maxLength={160} value={personalTitle} onChange={event => setPersonalTitle(event.target.value)} placeholder="Game installed on my PC"/></label><button className="button button-primary" type="submit" disabled={addingPersonalGame || !machines.length}><Plus size={17}/>{addingPersonalGame ? "Adding…" : "Add private game"}</button></form>
              {personalGames.length > 0 && <><p className="muted">Create a private catalog entry here, then pair the Host app and scan your Steam or Epic library. Select the installed title in the app and paste its catalog ID from this list. The app asks you to choose the exact local EXE; file paths stay on your PC. Add only games you have permission to stream.</p><p className="muted">VALORANT is not supported for cloud gaming by Riot and may be blocked by Vanguard. P2Playr does not bypass its anti-cheat and cannot list it as playable.</p>{personalGames.map(game => <div key={game.id} style={{ marginTop: 20 }}><strong>{game.title}</strong><small style={{ display: "block" }}>Catalog ID: <code>{game.id}</code></small><button className="button button-outline" type="button" onClick={() => void copyGameId(game)}><Copy size={16}/> Copy catalog ID</button><small className="field-hint" style={{ display: "block", marginTop: 8 }}>{game.availableHosts ? "Ready to play" : "Waiting for this title to be approved and hosted"}</small><div className="personal-game-sharing"><span>{game.sharedFree ? "Visible to every account · free" : "Only you can see this game"}</span><button className={`button ${game.sharedFree ? "button-outline" : "button-secondary"}`} type="button" disabled={busyGameId === game.id} onClick={() => void updateGameSharing(game, !game.sharedFree)}>{busyGameId === game.id ? "Saving…" : game.sharedFree ? "Make private" : "Share free with everyone"}</button></div><small className="field-hint">Public sharing is available only after rights review. Your PC remains the source.</small></div>)}</>}
            </div></section>
          <section className="earnings-section"><div className="section-heading"><div><span className="eyebrow">YOUR ACTIVITY</span><h2>Recent fiat earnings</h2><p>Coin earnings are tracked in your wallet.</p></div></div>{earnings?.earnings?.length ? <div className="earnings-table surface"><div className="earnings-head"><span>SESSION</span><span>DATE</span><span>STATUS</span><span>AMOUNT</span></div>{earnings.earnings.slice(0, 8).map(item => <div className="earnings-row" key={item.sessionId}><span>#{item.sessionId.slice(0, 8)}</span><span>{dateLabel(item.createdAt)}</span><span>{item.status}</span><strong>{rupees(item.amountPaise, 2)}</strong></div>)}</div> : <div className="earnings-empty surface"><TrendingUp size={24}/><span>Your fiat earnings will appear here.</span></div>}</section>
        </>}
      </>}
      </main><footer className="site-footer"><Link href="/" className="brand"><span className="brand-mark"><Gamepad2 size={18}/></span><span>P2Playr</span></Link><span>Your gaming PC. Your rules.</span><Link href="/">Explore games <ArrowRight size={14}/></Link></footer>
    </div>
    {authOpen && <AuthModal onClose={() => setAuthOpen(false)} onSuccess={() => { setLoading(true); void refresh(); }}/>}
    {walletOpen && <WalletModal onClose={() => setWalletOpen(false)}/>}
    {recoveryOpen && <RecoveryCodeModal onClose={() => setRecoveryOpen(false)}/>}
    {setupOpen && <div className="modal-backdrop" onMouseDown={() => setSetupOpen(false)}><section className="setup-modal surface" role="dialog" aria-modal="true" aria-label="Add a gaming PC" onMouseDown={event => event.stopPropagation()}><div className="modal-heading"><div><span className="eyebrow">HOST SETUP · STEP 1 OF 2</span><h2>Add your gaming PC</h2><p>Current host support requires Windows 11 and an NVIDIA GPU with NVENC. Enter the GPU model that will host games.</p></div><button className="icon-button" onClick={() => setSetupOpen(false)}><X size={21}/></button></div><form onSubmit={event => void createMachine(event)} className="setup-form"><label>PC name<input required value={newMachine.name} onChange={event => setNewMachine(current => ({ ...current, name: event.target.value }))} placeholder="My Gaming PC"/></label><label>NVIDIA GPU model<input required maxLength={100} value={newMachine.gpu} onChange={event => setNewMachine(current => ({ ...current, gpu: event.target.value }))} placeholder="GeForce RTX 4060"/><span className="field-hint">This Host Agent currently requires an NVIDIA GPU with NVENC.</span></label><label>Public host name <span className="optional">Optional</span><input maxLength={60} value={newMachine.publicHostName} onChange={event => setNewMachine(current => ({ ...current, publicHostName: event.target.value }))} placeholder="Shown to players — e.g. Campus Gamer"/><span className="field-hint">A private alias is generated if you leave this blank. Your email stays private.</span></label><label>Hourly rate ({platformConfig?.cashCheckoutEnabled ? "₹" : "coins"})<input type="number" min="10" max="50" step="1" required value={newMachine.basePricePerHourPaise / 100} onChange={event => setNewMachine(current => ({ ...current, basePricePerHourPaise: Math.round(Number(event.target.value) * 100) }))}/><span className="field-hint">Set the price in your market. You can change it any time.</span></label>{error && <div className="inline-error">{error}</div>}<button className="button button-primary full" disabled={creating}>{creating ? "Adding your PC…" : "Continue to pairing"}<ArrowRight size={17}/></button></form></section></div>}
    {pairing && <div className="modal-backdrop"><section className="pairing-modal surface" role="dialog" aria-modal="true" aria-label="Pair Host Agent"><div className="pairing-success"><Check size={25}/></div><span className="eyebrow">HOST SETUP · STEP 2 OF 2</span><h2>Pair the Host Agent.</h2><p>Install P2Playr Host on <strong>{pairing.machine.name}</strong>, open the app, and enter these pairing details. The one-time token is shown only here.</p><div className="token-box"><span>PAIR THIS GAMING PC</span><code>{pairingDetails}</code><button onClick={() => void copyPairingDetails()}><Copy size={16}/> Copy pairing details</button></div><div className="pairing-steps"><div><span>1</span><p>Install and open P2Playr Host on your gaming PC.</p></div><div><span>2</span><p>Enter the machine ID and one-time token in the app, then choose Pair.</p></div><div><span>3</span><p>Create a private game entry here, copy its catalog ID, and register the matching installed game in the Host app.</p></div></div><div className="pairing-note"><strong>Host requirements</strong><span>Current support requires Windows 11, an NVIDIA GPU with NVENC, and compatible FFmpeg. The Host app can request a per-user FFmpeg install and checks it before hosting. Steam and Epic discovery helps locate local games; each game still needs a supported executable and rights approval.</span><span>Use a separate standard Windows account without personal files. Session isolation still needs more security work before public game rentals.</span></div><a href={HOST_AGENT_SETUP_URL} download className="button button-primary full"><Download size={17}/> Install Host Agent</a><a href={downloadUrl} download className="button button-outline full"><Download size={17}/> Download portable Host app</a><button className="text-switch" onClick={() => setPairing(null)}>I’ve saved my pairing details · Go to dashboard</button><small>Save the token now. For safety, it won’t be shown again after this screen closes.</small></section></div>}
    {priceEditing && <div className="modal-backdrop" onMouseDown={() => setPriceEditing(null)}><div className="price-dialog surface" onMouseDown={event => event.stopPropagation()}><button className="icon-button modal-close" onClick={() => setPriceEditing(null)}><X size={18}/></button><span className="eyebrow">HOST PRICING</span><h2>Set your hourly rate</h2><p>Players see this rate before choosing your PC.</p><label>{platformConfig?.cashCheckoutEnabled ? "₹ per hour" : "Coins per hour"}<input type="number" min="10" max="50" value={priceValue} onChange={event => setPriceValue(Number(event.target.value))}/></label><span className="field-hint">Recommended for mainstream RTX PCs: {platformConfig?.cashCheckoutEnabled ? "₹20–₹30/hour" : "20–30 coins/hour"}.</span><button className="button button-primary full" disabled={priceValue < 10 || priceValue > 50} onClick={() => { const machine = machines.find(item => item.id === priceEditing); if (machine) void updateMachine(machine, { basePricePerHourPaise: Math.round(priceValue * 100) }, "Hourly rate updated"); setPriceEditing(null); }}>Save rate</button></div></div>}
    {stopConfirm && <div className="modal-backdrop"><div className="exit-dialog surface"><Power size={26}/><h2>Stop hosting now?</h2><p>{stopConfirm.currentSession ? "The current player's session will end immediately." : "Your PC will disappear from available host choices."}</p><div><button className="button button-ghost" onClick={() => setStopConfirm(null)}>Keep hosting</button><button className="button button-danger" onClick={() => { void updateMachine(stopConfirm, { hostingEnabled: false }, "Hosting stopped"); setStopConfirm(null); }}>Stop hosting</button></div></div></div>}
    {toast && <div className="toast"><Check size={17}/>{toast}</div>}
  </>;
}
