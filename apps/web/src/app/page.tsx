"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, ArrowUpRight, Check, ChevronDown, CircleHelp, Clock3, Coins, CreditCard, Gamepad2, Headphones, LockKeyhole, MonitorPlay, Search, ShieldCheck, Signal, SlidersHorizontal, Smartphone, Sparkles, UserRound, Wifi, X, Zap } from "lucide-react";
import { api, post, rupees, type Game, type Host, type Quote, type Session } from "@/lib/api";
import { AuthModal } from "@/components/AuthModal";
import { useAuth } from "@/components/AuthProvider";
import { PlayerStage } from "@/components/PlayerStage";
import { WalletModal } from "@/components/WalletModal";
import { SessionHistoryModal } from "@/components/SessionHistoryModal";
import { RecoveryCodeModal } from "@/components/RecoveryCodeModal";
import { loadPlayMode, savePlayMode, type PlayMode } from "@/lib/playModePreference";
import { checkoutOptions, type PlatformPaymentConfig } from "@/lib/checkoutOptions";

type Order = { orderId?: string; amountPaise: number; currency: string; keyId?: string; mode: "free" | "mock" | "razorpay" };
type RazorpaySuccess = { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string };
type RazorpayInstance = { open: () => void; on: (event: string, callback: (error: { error?: { description?: string } }) => void) => void };

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => RazorpayInstance;
  }
}

function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const old = document.querySelector<HTMLScriptElement>('script[data-razorpay="true"]');
    if (old) { old.addEventListener("load", () => resolve(), { once: true }); old.addEventListener("error", () => reject(new Error("UPI checkout could not load.")), { once: true }); return; }
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.dataset.razorpay = "true";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("UPI checkout could not load."));
    document.body.appendChild(script);
  });
}

function savedPlayMode(): PlayMode {
  if (typeof window === "undefined") return "pc";
  const coarsePointer = window.matchMedia("(pointer: coarse)").matches;
  try { return loadPlayMode(window.localStorage, coarsePointer); }
  catch { return coarsePointer ? "phone" : "pc"; }
}

function GameCard({ game, index, onClick }: { game: Game; index: number; onClick: () => void }) {
  const live = game.availableHosts > 0;
  return <button className={`game-card card-art-${index % 6}`} onClick={onClick} aria-label={`View hosts for ${game.title}`}>
    {game.imageUrl && <span className="game-card-image" style={{ backgroundImage: `url(${game.imageUrl})` }}/ >}
    <span className="game-card-shine"/>
    <span className="game-card-top"><span className={`availability-badge ${live ? "available" : "unavailable"}`}><span/>{live ? `${game.availableHosts} ${game.availableHosts === 1 ? "PC" : "PCs"} ready` : "No PC online"}</span><span className="card-arrow"><ArrowUpRight size={18}/></span></span>
    <span className="game-card-monogram" aria-hidden="true">{game.title.slice(0, 1)}</span>
    <span className="game-card-bottom"><span className="game-title">{game.title}</span><span className="game-card-meta"><span>{game.sharedFree ? "Shared · free on the host PC" : game.personalOnly ? "Private · free on your PC" : game.isDemoFree ? "Free campus play" : game.fromPricePaise !== null ? `From ${rupees(game.fromPricePaise)}/hr` : "See host options"} · {game.availableHosts} ready</span><ArrowRight size={17}/></span></span>
  </button>;
}

function coinRate(paise: number, scale: number) {
  const units = Math.ceil(paise * scale / 100);
  return `${(units / scale).toLocaleString(undefined, { maximumFractionDigits: 2 })} coins`;
}

function HostPicker({ game, onClose, onPlay, cashEnabled, coinScale }: { game: Game; onClose: () => void; onPlay: (host: Host) => void; cashEnabled: boolean; coinScale: number }) {
  const [hosts, setHosts] = useState<Host[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { const result = await api<{ hosts: Host[] }>(`/games/${encodeURIComponent(game.id)}/hosts`); setHosts(result.hosts); setError(""); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not load hosts."); }
    finally { setLoading(false); }
  }, [game.id]);
  useEffect(() => { void load(); const refresh = window.setInterval(() => void load(), 15000); return () => window.clearInterval(refresh); }, [load]);

  return <div className="modal-backdrop" onMouseDown={onClose}><section className="host-picker surface" role="dialog" aria-modal="true" aria-label={`${game.title} hosts`} onMouseDown={event => event.stopPropagation()}>
    <div className="picker-heading"><div><span className="eyebrow">{game.personalOnly && !game.sharedFree ? "YOUR GAMING PC" : "CHOOSE YOUR PC"}</span><h2>{game.title}</h2><p>{game.sharedFree ? "Play the game shared by this host." : game.personalOnly ? "Stream this private game from your own PC." : "Pick a host with the connection and price that suit you."}</p></div><button className="icon-button" onClick={onClose} aria-label="Close"><X size={22}/></button></div>
    <div className="picker-summary"><span><span className="live-dot"/> {hosts.length} {hosts.length === 1 ? "PC" : "PCs"} available now · {game.activePlayers} playing</span><span><ShieldCheck size={15}/>{game.personalOnly && !game.sharedFree ? "Only your account can start this game" : "Host availability is checked live"}</span></div>
    {loading ? <div className="picker-state"><div className="skeleton-row"/><div className="skeleton-row"/></div> : error ? <div className="picker-state"><CircleHelp size={30}/><h3>Couldn't load hosts</h3><p>{error}</p><button className="button button-secondary" onClick={() => void load()}>Try again</button></div> : hosts.length === 0 ? <div className="picker-state"><MonitorPlay size={34}/><h3>No PC online for this game yet</h3><p>Hosts choose when their gaming PCs are available. Check back shortly or explore another game.</p><button className="button button-secondary" onClick={onClose}>Explore games</button></div> : <div className="host-list">
      {hosts.map((host, index) => <div className={`host-option ${index === 0 ? "best-host" : ""}`} key={host.installationId}>
        <div className="host-rank"><div className="host-icon"><MonitorPlay size={21}/></div><div><span className="host-badge">{index === 0 ? <><Zap size={13}/> BEST CONNECTION</> : `OPTION ${index + 1}`}</span><h3>{host.gpu}</h3><span className="muted">Hosted by {host.hostDisplayName || "Community host"} · {host.name}{host.ramGb ? ` · ${host.ramGb} GB RAM` : ""}</span></div></div>
        <div className="host-facts"><div><span>CONNECTION</span><strong className="quality-text"><Signal size={16}/> {host.connectionQuality || "Available"}</strong><small>{host.latencyMs === null || host.latencyMs === undefined ? "Measured on connect" : `${host.latencyMs} ms estimated`}</small></div><div><span>RELIABILITY SCORE</span><strong>{host.reliability === undefined ? "New host" : `${Math.round(host.reliability)}/100`}</strong><small>Based on session history</small></div><div><span>PRICE</span><strong>{game.isDemoFree || game.sharedFree || (game.personalOnly && !game.sharedFree) ? "Free" : cashEnabled ? rupees(host.pricePerHourPaise) : coinRate(host.pricePerHourPaise, coinScale)}<em>{game.personalOnly && !game.sharedFree ? " personal play" : game.isDemoFree || game.sharedFree ? " free play" : "/hour"}</em></strong><small>{host.surgePaise > 0 ? `${cashEnabled ? rupees(host.surgePaise) : coinRate(host.surgePaise, coinScale)}/hr demand adjustment` : "Choose 15, 30 or 60 min"}</small>{!game.personalOnly && <small>Host earning: {cashEnabled ? rupees(host.potentialHostEarningsPerHourPaise) : coinRate(host.potentialHostEarningsPerHourPaise, coinScale)}/hr estimate</small>}</div></div>
        <button className={`button ${index === 0 ? "button-primary" : "button-secondary"} host-play`} onClick={() => onPlay(host)}>Play on this PC <ArrowRight size={17}/></button>
      </div>)}
    </div>}
  </section></div>;
}

function Checkout({ game, host, onClose, onStarted, platformConfig, paymentConfigLoading, paymentConfigError, paymentConfigRetry }: { game: Game; host: Host; onClose: () => void; onStarted: (session: Session, playMode: PlayMode) => void; platformConfig: PlatformPaymentConfig | null; paymentConfigLoading: boolean; paymentConfigError: string; paymentConfigRetry: () => Promise<void> }) {
  const { user } = useAuth();
  const [minutes, setMinutes] = useState<15 | 30 | 60>(30);
  const [playMode, setPlayMode] = useState<PlayMode>(savedPlayMode);
  const [coinBalanceUnits, setCoinBalanceUnits] = useState<number | null>(null);
  const [reviewQuote, setReviewQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const currentQuote = reviewQuote?.minutes === minutes ? reviewQuote : null;
  const estimatedPaise = game.isDemoFree ? 0 : currentQuote?.amountPaise ?? Math.ceil(host.pricePerHourPaise * minutes / 60);
  const basePaise = game.isDemoFree ? 0 : currentQuote?.basePricePerHourPaise ?? Math.ceil(host.basePricePerHourPaise * minutes / 60);
  const paymentOptions = checkoutOptions(game.personalOnly === true && !game.sharedFree, game.isDemoFree, platformConfig);
  const coinScale = platformConfig?.coinScale ?? 100;
  const coinCostUnits = Math.ceil(estimatedPaise * coinScale / 100);
  const coinDisplay = (units: number) => (units / coinScale).toLocaleString(undefined, { maximumFractionDigits: 2 });
  const coinOnly = paymentOptions.primary === "coins" || paymentOptions.paidPublic && platformConfig?.cashCheckoutEnabled !== true && platformConfig?.coinsEnabled !== false;
  useEffect(() => {
    let current = true;
    if (user) void api<{ balanceUnits: number }>("/coins/wallet").then(wallet => { if (current) setCoinBalanceUnits(wallet.balanceUnits); }).catch(() => { if (current) setCoinBalanceUnits(null); });
    return () => { current = false; };
  }, [user?.id]);

  function setAndSaveMode(mode: PlayMode) {
    setPlayMode(mode);
    try { savePlayMode(window.localStorage, mode); } catch { /* The current choice still applies to this session. */ }
  }

  function preparePhoneMode() {
    if (playMode !== "phone" || document.fullscreenElement) return;
    const fullscreen = document.documentElement.requestFullscreen?.();
    void fullscreen?.then(() => {
      const orientation = screen.orientation as ScreenOrientation & { lock?: (mode: string) => Promise<void> };
      return orientation.lock?.("landscape");
    }).catch(() => {});
  }

  async function play() {
    if (paymentOptions.paidPublic && !paymentOptions.showCash) {
      setError("Cash checkout is not enabled. Use an available coin option or try again later.");
      return;
    }
    preparePhoneMode();
    setBusy(true); setError("");
    let sessionId: string | undefined;
    try {
      await api("/rtc/config");
      const reservation = await post<{ session: Session; quote: Quote }>("/sessions/reserve", { installationId: host.installationId, minutes });
      sessionId = reservation.session.id;
      if (reservation.quote.amountPaise !== estimatedPaise) {
        await post(`/sessions/${sessionId}/end`); sessionId = undefined;
        setReviewQuote(reservation.quote);
        setError(`The host price changed. Review the updated total of ${rupees(reservation.quote.amountPaise, 2)} before starting.`);
        return;
      }
      const order = await post<Order>(`/sessions/${sessionId}/payment/order`);
      if (order.mode === "free") {
        const result = await post<{ session: Session }>(`/sessions/${sessionId}/payment/free`);
        onStarted(result.session, playMode);
        return;
      }
      if (order.mode === "mock") {
        const result = await post<{ session: Session }>(`/sessions/${sessionId}/payment/mock`);
        onStarted(result.session, playMode);
        return;
      }
      if (!order.keyId || !order.orderId) throw new Error("UPI checkout is unavailable right now.");
      await loadRazorpay();
      if (!window.Razorpay) throw new Error("UPI checkout could not load.");
      const payment = await new Promise<RazorpaySuccess>((resolve, reject) => {
        const checkout = new window.Razorpay!({
          key: order.keyId,
          amount: order.amountPaise,
          currency: order.currency || "INR",
          order_id: order.orderId,
          name: "P2Playr",
          description: `${minutes} minutes of ${game.title}`,
          prefill: { email: user?.email },
          theme: { color: "#a9f06a" },
          config: { display: { blocks: { upi: { name: "Pay with UPI", instruments: [{ method: "upi" }] } }, sequence: ["block.upi"], preferences: { show_default_blocks: true } } },
          handler: (result: RazorpaySuccess) => resolve(result),
          modal: { ondismiss: () => reject(new Error("Checkout was cancelled. Your host reservation has been released.")) },
        });
        checkout.on("payment.failed", event => reject(new Error(event.error?.description || "Payment failed. Please try again.")));
        checkout.open();
      });
      await post<{ ok: boolean }>(`/sessions/${sessionId}/payment/verify`, payment);
      const result = await api<{ session: Session }>(`/sessions/${sessionId}`);
      onStarted(result.session, playMode);
    } catch (cause) {
      if (sessionId) void post(`/sessions/${sessionId}/end`).catch(() => {});
      setError(cause instanceof Error ? cause.message : "Could not start your session.");
    } finally { setBusy(false); }
  }

  async function playWithCoins() {
    if (!paymentOptions.showCoins) {
      setError("Coin checkout is not enabled right now.");
      return;
    }
    preparePhoneMode();
    setBusy(true); setError("");
    let sessionId: string | undefined;
    try {
      await api("/rtc/config");
      const reservation = await post<{ session: Session; quote: Quote }>("/sessions/reserve", { installationId: host.installationId, minutes });
      sessionId = reservation.session.id;
      if (reservation.quote.amountPaise !== estimatedPaise) {
        await post(`/sessions/${sessionId}/end`); sessionId = undefined;
        setReviewQuote(reservation.quote);
        setError(`The host price changed. Review the updated total of ${coinDisplay(Math.ceil(reservation.quote.amountPaise * coinScale / 100))} coins before checkout.`);
        return;
      }
      const result = await post<{ session: Session }>(`/sessions/${sessionId}/payment/coins`);
      api<{ balanceUnits: number }>("/coins/wallet").then(wallet => setCoinBalanceUnits(wallet.balanceUnits)).catch(() => {});
      onStarted(result.session, playMode);
    } catch (cause) {
      if (sessionId) void post(`/sessions/${sessionId}/end`).catch(() => {});
      setError(cause instanceof Error ? cause.message : "Could not start your coin session.");
    } finally { setBusy(false); }
  }

  return <div className="modal-backdrop" onMouseDown={onClose}><section className="checkout-modal surface" role="dialog" aria-modal="true" aria-label="Checkout" onMouseDown={event => event.stopPropagation()}>
    <div className="checkout-top"><span className="eyebrow">READY TO PLAY?</span><button className="icon-button" onClick={onClose} aria-label="Close"><X size={21}/></button></div>
    <h2>{game.personalOnly && !game.sharedFree ? "Play from your PC." : "One step to game time."}</h2><p className="muted">{game.personalOnly ? "Choose your play time. No payment is needed." : "Choose your play time. Your game opens right here after checkout."}</p>
    <div className="checkout-game"><span className="checkout-game-icon"><Gamepad2 size={22}/></span><div><strong>{game.title}</strong><span>{host.gpu} · {host.connectionQuality || "Available connection"}</span></div></div>
    <div className="play-mode-picker" role="group" aria-label="Choose how you will play">
      <button type="button" className={playMode === "phone" ? "selected" : ""} aria-pressed={playMode === "phone"} onClick={() => setAndSaveMode("phone")}><Smartphone size={20}/><span><strong>Phone</strong><small>Touch controls · landscape recommended</small></span></button>
      <button type="button" className={playMode === "pc" ? "selected" : ""} aria-pressed={playMode === "pc"} onClick={() => setAndSaveMode("pc")}><MonitorPlay size={20}/><span><strong>PC</strong><small>Keyboard and mouse</small></span></button>
    </div>
    <div className="checkout-section-title"><span>PLAY TIME</span><span>{game.personalOnly && !game.sharedFree ? "Free personal play" : game.isDemoFree || game.sharedFree ? "Free play" : `${coinOnly ? coinRate(currentQuote?.pricePerHourPaise ?? host.pricePerHourPaise, coinScale) : rupees(currentQuote?.pricePerHourPaise ?? host.pricePerHourPaise)}/hour`}</span></div>
    <div className="duration-options">{([15, 30, 60] as const).map(value => <button key={value} className={minutes === value ? "selected" : ""} onClick={() => { setMinutes(value); setReviewQuote(null); setError(""); }}><strong>{value}</strong><span>min</span></button>)}</div>
    {game.personalOnly && !game.sharedFree ? <div className="price-total"><span>Personal play</span><strong>Free</strong></div> : <div className="price-lines"><div><span>Base game time · {minutes} min</span><strong>{coinOnly ? `${coinDisplay(Math.ceil(basePaise * coinScale / 100))} coins` : rupees(basePaise, 2)}</strong></div><div><span>Demand adjustment</span><strong>{coinOnly ? `${coinDisplay(Math.ceil((estimatedPaise - basePaise) * coinScale / 100))} coins` : rupees(estimatedPaise - basePaise, 2)}</strong></div><div><span>Platform fee</span><strong>{coinOnly ? "0 coins" : "₹0"}</strong></div><div className="price-total"><span>{coinOnly ? "Total in coins" : "Due now"}</span><strong>{coinOnly ? `${coinDisplay(coinCostUnits)} coins` : rupees(estimatedPaise, 2)}</strong></div></div>}
    {error && <div className="inline-error" role="alert">{error}</div>}
      {paymentOptions.showPlay && <button className="button button-primary full checkout-pay" onClick={() => void play()} disabled={busy}>{busy ? "Starting your session…" : game.personalOnly && !game.sharedFree ? "Play from my PC" : "Start free session"}<ArrowRight size={19}/></button>}
      {paymentOptions.showCash && <button className={`button ${paymentOptions.primary === "cash" ? "button-primary" : "button-outline"} full checkout-pay`} onClick={() => void play()} disabled={busy}>{busy ? "Starting your session…" : "Pay & play"}<ArrowRight size={19}/></button>}
      {paymentOptions.showCoins && <button className={`button ${paymentOptions.primary === "coins" ? "button-primary" : "button-outline"} full checkout-pay`} onClick={() => void playWithCoins()} disabled={busy || coinBalanceUnits === null || coinBalanceUnits < coinCostUnits} title={coinBalanceUnits === null ? "Wallet balance unavailable" : undefined}><Coins size={17}/>{busy ? "Starting your session…" : coinBalanceUnits === null ? "Wallet unavailable" : coinBalanceUnits < coinCostUnits ? `Need ${coinDisplay(coinCostUnits)} coins · balance ${coinDisplay(coinBalanceUnits)}` : `Use ${coinDisplay(coinCostUnits)} coins`}<ArrowRight size={19}/></button>}
      {paymentOptions.paidPublic && !platformConfig && <div className={paymentConfigError ? "inline-error" : "picker-summary"} role={paymentConfigError ? "alert" : "status"}>{paymentConfigLoading ? "Checking available payment options…" : paymentConfigError ? <>Payment options could not be checked. Paid play is paused. <button className="button button-outline" type="button" onClick={() => void paymentConfigRetry()} disabled={paymentConfigLoading}>Retry</button></> : "Checking available payment options…"}</div>}
      {paymentOptions.paidPublic && platformConfig && !paymentOptions.showCash && !paymentOptions.showCoins && <div className="picker-summary" role="status">Paid checkout is not enabled for this game right now.</div>}
      {paymentOptions.showCoins && <small className="field-hint" style={{ display: "block", textAlign: "center" }}>{paymentOptions.showCash ? "Coin option" : "Coin checkout"} reserves {coinDisplay(coinCostUnits)} coins from your wallet. Final charge is based on play time; unused coins are returned.</small>}
      {paymentOptions.showPlay && <p className="checkout-note"><ShieldCheck size={15}/>{game.personalOnly && !game.sharedFree ? "Only your account can launch this game. No payment details needed." : "Free session. Sign in to play; no payment details needed."}</p>}
      {paymentOptions.paidPublic && paymentOptions.showCash && <p className="checkout-note"><ShieldCheck size={15}/>{paymentOptions.showCoins ? "Cash checkout is enabled. Coin sessions reserve the quoted amount and return unused coins after play." : "Cash checkout is enabled for this session."}</p>}
  </section></div>;
}

export default function HomePage() {
  const { user, loading: authLoading, logout } = useAuth();
  const [games, setGames] = useState<Game[]>([]);
  const [personalGames, setPersonalGames] = useState<Game[]>([]);
  const [personalLoadError, setPersonalLoadError] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [selectedGame, setSelectedGame] = useState<Game | null>(null);
  const [selectedHost, setSelectedHost] = useState<Host | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [pendingHost, setPendingHost] = useState<Host | null>(null);
  const [player, setPlayer] = useState<{ session: Session; game: Game; playMode: PlayMode } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [platformConfig, setPlatformConfig] = useState<PlatformPaymentConfig | null>(null);
  const [paymentConfigLoading, setPaymentConfigLoading] = useState(true);
  const [paymentConfigError, setPaymentConfigError] = useState("");
  const paymentConfigRevision = useRef(0);
  const previousUserId = useRef<string | null | undefined>(undefined);

  const loadGames = useCallback(async () => {
    try { const result = await api<{ games: Game[] }>("/games"); setGames(result.games); setLoadError(""); }
    catch (cause) { setLoadError(cause instanceof Error ? cause.message : "Could not load games."); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void loadGames(); const refresh = window.setInterval(() => void loadGames(), 20000); return () => window.clearInterval(refresh); }, [loadGames]);
  const loadPlatformConfig = useCallback(async () => {
    const revision = ++paymentConfigRevision.current;
    setPaymentConfigLoading(true); setPaymentConfigError("");
    try {
      const config = await api<PlatformPaymentConfig>("/platform/config");
      if (!Number.isSafeInteger(config.coinScale) || config.coinScale <= 0 || typeof config.coinsEnabled !== "boolean" || typeof config.cashCheckoutEnabled !== "boolean") throw new Error("Payment settings were incomplete.");
      if (revision === paymentConfigRevision.current) setPlatformConfig(config);
    } catch (cause) {
      if (revision === paymentConfigRevision.current) { setPlatformConfig(null); setPaymentConfigError(cause instanceof Error ? cause.message : "Could not check payment availability."); }
    } finally { if (revision === paymentConfigRevision.current) setPaymentConfigLoading(false); }
  }, []);
  useEffect(() => { void loadPlatformConfig(); }, [loadPlatformConfig]);
  useEffect(() => {
    const nextUserId = user?.id ?? null;
    const oldUserId = previousUserId.current;
    previousUserId.current = nextUserId;
    if (oldUserId !== undefined && oldUserId !== nextUserId && oldUserId !== null) {
      setPersonalGames([]); setPersonalLoadError(""); setSelectedGame(null); setSelectedHost(null);
      setPendingHost(null); setPlayer(null); setAuthOpen(false); setWalletOpen(false); setHistoryOpen(false); setRecoveryOpen(false); setMenuOpen(false);
    }
  }, [user?.id]);
  useEffect(() => {
    if (!user) { setPersonalGames([]); setPersonalLoadError(""); return; }
    let current = true;
    const load = () => void api<{ games: Game[] }>("/me/games")
      .then(result => { if (current) { setPersonalGames(result.games); setPersonalLoadError(""); } })
      .catch(cause => { if (current) setPersonalLoadError(cause instanceof Error ? cause.message : "Could not load your games."); });
    setPersonalGames([]); setPersonalLoadError("");
    load(); const refresh = window.setInterval(load, 20000);
    return () => { current = false; window.clearInterval(refresh); };
  }, [user?.id]);
  useEffect(() => { if (!notice) return; const timer = window.setTimeout(() => setNotice(""), 5000); return () => window.clearTimeout(timer); }, [notice]);

  const visiblePersonalGames = personalGames.filter(game => !game.sharedFree);
  const filtered = useMemo(() => (query.trim() ? [...visiblePersonalGames, ...games] : games)
    .filter(game => game.title.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => b.availableHosts - a.availableHosts), [games, visiblePersonalGames, query]);
  const liveCount = [...visiblePersonalGames, ...games].reduce((sum, game) => sum + game.availableHosts, 0);
  const quickGames = (visiblePersonalGames.length ? visiblePersonalGames : games).slice(0, 3);

  function chooseHost(host: Host) {
    if (!user) { setPendingHost(host); setAuthOpen(true); return; }
    setSelectedHost(host);
  }

  function authSuccess() {
    if (pendingHost) { setSelectedHost(pendingHost); setPendingHost(null); }
  }

  return <>
    <div className="site-wrap">
      <header className="site-header"><Link href="/" className="brand" aria-label="P2Playr home"><span className="brand-mark"><Gamepad2 size={21}/></span><span>P2Playr</span></Link><nav><Link href="/" className="nav-active">Explore</Link><Link href="/host">Host a PC</Link></nav><div className="header-right"><span className="header-live"><span className="live-dot"/>{liveCount > 0 ? `${liveCount} live game ${liveCount === 1 ? "slot" : "slots"}` : "Hosts coming online"}</span>{authLoading ? <span className="account-skeleton"/> : user ? <div className="account-wrap"><button className="account-button" onClick={() => setMenuOpen(current => !current)}><UserRound size={16}/><span>{user.name.split(" ")[0]}</span><ChevronDown size={14}/></button>{menuOpen && <div className="account-menu surface"><span>{user.email}</span><button onClick={() => { setWalletOpen(true); setMenuOpen(false); }}><Coins size={15}/> Coins & transfers</button><button onClick={() => { setHistoryOpen(true); setMenuOpen(false); }}><Clock3 size={15}/> Play history</button><button onClick={() => { setRecoveryOpen(true); setMenuOpen(false); }}><LockKeyhole size={15}/> Account recovery code</button><Link href="/host" onClick={() => setMenuOpen(false)}>Host dashboard</Link><button onClick={() => { void logout(); setMenuOpen(false); }}>Sign out</button></div>}</div> : <button className="button button-outline sign-in" onClick={() => setAuthOpen(true)}>Sign in <ArrowRight size={16}/></button>}</div></header>

      <main>
        {user && (visiblePersonalGames.length > 0 || personalLoadError) && <section className="private-library" id="my-pc"><div className="private-library-head"><div><span className="eyebrow">YOUR HOST PC</span><h2>Games on my PC</h2><p>Choose a listed game. Each game starts only when you select it.</p></div><Link href="/host#personal-games" className="button button-outline">Manage games <ArrowRight size={16}/></Link></div>
          {personalLoadError ? <div className="catalog-empty"><Wifi size={24}/><h3>Couldn’t load your games</h3><p>{personalLoadError}</p></div>
            : <div className="game-grid">{visiblePersonalGames.map((game, index) => <GameCard key={game.id} game={game} index={index} onClick={() => setSelectedGame(game)}/>)}</div>}
        </section>}
        <section className="hero"><div className="hero-copy"><span className="eyebrow hero-eyebrow"><span className="eyebrow-line"/> COMMUNITY PC GAMING</span><h1>What do you want<br/><em>to play?</em></h1><p>Stream games that are available from community PCs, right in your browser. Game and host availability varies.</p><div className="hero-search"><Search size={22}/><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search for a game…" aria-label="Search games"/>{query && <button onClick={() => setQuery("")} aria-label="Clear search"><X size={18}/></button>}<span className="search-shortcut">EXPLORE</span></div><div className="hero-quick"><span className="eyebrow">{liveCount ? "READY NOW" : "IN THE LIBRARY"}</span>{quickGames.map(game => <button key={game.id} onClick={() => setSelectedGame(game)}>{game.title}<span>{game.availableHosts ? `${game.availableHosts} PC ready` : "View game"}</span><ArrowRight size={14}/></button>)}</div></div><div className="hero-visual" aria-hidden="true"><div className="visual-orbit orbit-one"/><div className="visual-orbit orbit-two"/><div className="visual-monitor"><div className="visual-screen"><div className="visual-horizon"/><div className="visual-sun"/><div className="visual-mountain mountain-back"/><div className="visual-mountain mountain-front"/><span className="screen-chip"><span className="live-dot"/> STREAMING</span></div><div className="visual-monitor-stand"/></div><div className="floating-controller"><Gamepad2 size={54} strokeWidth={1.5}/></div><div className="visual-stat"><Signal size={15}/><span>LOW LATENCY</span></div></div></section>

        <section className="catalog" id="games"><div className="section-heading"><div><span className="eyebrow">COMMUNITY LIBRARY</span><h2>{query ? "Search results" : "Community games"}</h2><p>{query ? `Games matching “${query}”` : "Choose a public game and an available host PC."}</p></div><div className="catalog-count"><SlidersHorizontal size={15}/>{filtered.length} {filtered.length === 1 ? "game" : "games"}</div></div>
          {loading ? <div className="game-grid"><div className="game-card-skeleton"/><div className="game-card-skeleton"/><div className="game-card-skeleton"/></div> : loadError ? <div className="catalog-empty"><Wifi size={30}/><h3>Couldn’t load games</h3><p>{loadError}</p><button className="button button-secondary" onClick={() => void loadGames()}>Try again</button></div> : filtered.length ? <div className="game-grid">{filtered.map((game, index) => <GameCard key={game.id} game={game} index={index} onClick={() => setSelectedGame(game)}/>)}</div> : <div className="catalog-empty"><Search size={30}/><h3>{query ? "No matching games" : "The library is getting ready"}</h3><p>{query ? "Try another search or browse all games." : "A host needs to make a game available before it appears here."}</p>{query && <button className="button button-secondary" onClick={() => setQuery("")}>Show all games</button>}</div>}
        </section>

        <section className="how-panel"><div><span className="eyebrow">HOW IT WORKS</span><h2>From search to play,<br/><em>just like that.</em></h2></div><div className="steps"><div><span>01</span><Search size={22}/><strong>Find your game</strong><p>See the PCs that have it ready.</p></div><div><span>02</span><Signal size={22}/><strong>Choose a host</strong><p>Pick the connection and price you like.</p></div><div><span>03</span><Gamepad2 size={22}/><strong>Play here</strong><p>Stream to any browser with zero install.</p></div></div></section>
        <section className="host-callout"><div className="host-callout-glow"/><div><span className="eyebrow">OWN A GAMING PC?</span><h2>Let your PC earn<br/>when you’re away.</h2><p>Choose your games, set your rate, and stay in control.</p><Link href="/host" className="button button-primary">Become a host <ArrowRight size={18}/></Link></div><div className="earn-card"><span className="earn-card-icon"><MonitorPlay size={22}/></span><span>YOUR PC</span><strong>Ready to earn.</strong><div><span>YOU CONTROL</span><b>Games · Pricing · Availability</b></div></div></section>
      </main>
      <footer className="site-footer"><Link href="/" className="brand" aria-label="P2Playr home"><span className="brand-mark"><Gamepad2 size={18}/></span><span>P2Playr</span></Link><span>Play PC games from wherever you are.</span><Link href="/host">Host a PC <ArrowUpRight size={14}/></Link></footer>
    </div>
    {selectedGame && !selectedHost && <HostPicker game={selectedGame} onClose={() => setSelectedGame(null)} onPlay={chooseHost} cashEnabled={platformConfig?.cashCheckoutEnabled === true} coinScale={platformConfig?.coinScale ?? 100}/>}
    {selectedGame && selectedHost && !player && <Checkout game={selectedGame} host={selectedHost} platformConfig={platformConfig} paymentConfigLoading={paymentConfigLoading} paymentConfigError={paymentConfigError} paymentConfigRetry={loadPlatformConfig} onClose={() => setSelectedHost(null)} onStarted={(session, playMode) => { setPlayer({ session, game: selectedGame, playMode }); setSelectedHost(null); setSelectedGame(null); }}/>}
    {authOpen && <AuthModal onClose={() => { setAuthOpen(false); setPendingHost(null); }} onSuccess={authSuccess}/>}
    {walletOpen && <WalletModal onClose={() => setWalletOpen(false)}/>}
    {historyOpen && <SessionHistoryModal onClose={() => setHistoryOpen(false)}/>}
    {recoveryOpen && <RecoveryCodeModal onClose={() => setRecoveryOpen(false)}/>}
    {player && <PlayerStage session={player.session} gameTitle={player.game.title} playMode={player.playMode} personalFree={player.game.personalOnly === true && !player.game.sharedFree} onReturn={() => { setPlayer(null); void loadGames(); }} onSwitchHost={() => { setSelectedGame(player.game); setPlayer(null); }}/ >}
    {notice && <div className="toast"><Check size={17}/>{notice}</div>}
  </>;
}
