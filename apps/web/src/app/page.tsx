"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, ArrowUpRight, Check, ChevronDown, CircleHelp, Clock3, Coins, Gamepad2, Headphones, LockKeyhole, MonitorPlay, Search, ShieldCheck, Signal, SlidersHorizontal, Smartphone, Sparkles, UserRound, Wifi, X, Zap } from "lucide-react";
import { api, post, type Game, type Host, type Quote, type Session } from "@/lib/api";
import { AuthModal } from "@/components/AuthModal";
import { useAuth } from "@/components/AuthProvider";
import { PlayerStage } from "@/components/PlayerStage";
import { WalletModal } from "@/components/WalletModal";
import { SessionHistoryModal } from "@/components/SessionHistoryModal";
import { RecoveryCodeModal } from "@/components/RecoveryCodeModal";
import { loadPlayMode, savePlayMode, type PlayMode } from "@/lib/playModePreference";
import { checkoutOptions, DEFAULT_SESSION_PRICE_COIN_UNITS, type PlatformPaymentConfig } from "@/lib/checkoutOptions";
import { checkoutWalletAction } from "@/lib/checkoutWalletAction";
import { selectLibraryViews, type LibraryGame } from "@/lib/library";
import { isFreeSession, isPrivateGame } from "@/lib/gameAccess";

function savedPlayMode(): PlayMode {
  if (typeof window === "undefined") return "pc";
  const coarsePointer = window.matchMedia("(pointer: coarse)").matches;
  try { return loadPlayMode(window.localStorage, coarsePointer); }
  catch { return coarsePointer ? "phone" : "pc"; }
}

function GameCard({ game, index, onClick, coinScale, sessionPriceCoinUnits }: { game: LibraryGame; index: number; onClick: () => void; coinScale: number; sessionPriceCoinUnits: number }) {
  const live = game.availableHosts > 0;
  const gameOffer = isPrivateGame(game) ? "Free on your PC" :
    `${coinAmount(game.sessionPriceCoinUnits ?? sessionPriceCoinUnits, coinScale)} coins/session`;
  return <button className={`game-card card-art-${index % 6}`} onClick={onClick} aria-label={`View hosts for ${game.title}`}>
    {game.imageUrl && <span className="game-card-image" style={{ backgroundImage: `url(${game.imageUrl})` }}/>}
    <span className="game-card-shine"/>
    <span className="game-card-top"><span className={`availability-badge ${live ? "available" : "unavailable"}`}><span/>{live ? `${game.availableHosts} ${game.availableHosts === 1 ? "PC" : "PCs"} ready` : "Not ready to play"}</span><span className="card-arrow"><ArrowUpRight size={18}/></span></span>
    <span className="game-card-monogram" aria-hidden="true">{game.title.slice(0, 1)}</span>
    <span className="game-card-bottom">{game.accountOwned && <span className="game-owner-badge"><MonitorPlay size={13}/>{isPrivateGame(game) ? "PRIVATE · YOUR PC" : "YOUR PC · COMMUNITY"}</span>}<span className="game-title">{game.title}</span><span className="game-card-meta"><span>{gameOffer} · {game.availableHosts} ready</span><ArrowRight size={17}/></span></span>
  </button>;
}

function coinAmount(units: number, scale: number) {
  return (units / (scale || 100)).toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function newSessionErrorMessage(cause: unknown, isFree: boolean) {
  const message = cause instanceof Error ? cause.message : "";
  if (/cash checkout is disabled|different payment method is already selected/i.test(message)) {
    return isFree
      ? "This free session could not be confirmed. Choose the host again."
      : "This coin reservation could not be confirmed. Review the quote and try again.";
  }
  if (/not enough coins|insufficient.*balance/i.test(message)) {
    return "Not enough coins for this session. Open your wallet and try again.";
  }
  return message || "Could not start your session.";
}

function HostPicker({ game, onClose, onPlay, coinScale, sessionPriceCoinUnits }: { game: Game; onClose: () => void; onPlay: (host: Host) => void; coinScale: number; sessionPriceCoinUnits: number }) {
  const [hosts, setHosts] = useState<Host[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    if (game.gameplayMode !== "offline") {
      setHosts([]); setError("This game isn’t confirmed for offline play."); setLoading(false);
      return;
    }
    try { const result = await api<{ hosts: Host[] }>(`/games/${encodeURIComponent(game.id)}/hosts`); setHosts(result.hosts); setError(""); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not load hosts."); }
    finally { setLoading(false); }
  }, [game.id, game.gameplayMode]);
  useEffect(() => { void load(); const refresh = window.setInterval(() => void load(), 15000); return () => window.clearInterval(refresh); }, [load]);
  return <div className="modal-backdrop" onMouseDown={onClose}><section className="host-picker surface" role="dialog" aria-modal="true" aria-label={`${game.title} hosts`} onMouseDown={event => event.stopPropagation()}>
    <div className="picker-heading"><div><span className="eyebrow">{isPrivateGame(game) ? "YOUR GAMING PC" : "CHOOSE A HOST PC"}</span><h2>{game.title}</h2><p>{isPrivateGame(game) ? "Stream this private game from your own PC." : `Community play costs ${coinAmount(game.sessionPriceCoinUnits ?? sessionPriceCoinUnits, coinScale)} coins per session. Your own PC is free.`}</p></div><button className="icon-button" onClick={onClose} aria-label="Close"><X size={22}/></button></div>
    <div className="picker-summary"><span><span className="live-dot"/> {loading ? "Finding available PCs…" : error ? "PC availability couldn’t be checked" : `${hosts.length} ${hosts.length === 1 ? "PC" : "PCs"} available now · ${game.activePlayers} playing`}</span><span><ShieldCheck size={15}/>{isPrivateGame(game) ? "Only your account can start this game" : "Host availability is checked live"}</span></div>
    {loading ? <div className="picker-state"><div className="skeleton-row"/><div className="skeleton-row"/></div> : error ? <div className="picker-state"><CircleHelp size={30}/><h3>Couldn't load hosts</h3><p>{error}</p><button className="button button-secondary" onClick={() => void load()}>Try again</button></div> : hosts.length === 0 ? <div className="picker-state"><MonitorPlay size={34}/><h3>No PC online for this game yet</h3><p>Hosts choose when their gaming PCs are available. Check back shortly or browse another offline game.</p><button className="button button-secondary" onClick={onClose}>Browse offline games</button></div> : <div className="host-list">
      {hosts.map((host, index) => {
        const freeForHost = isFreeSession(game, host);
        const personalPlay = isPrivateGame(game) || host.personalFree === true;
        const pricePerSession = host.sessionPriceCoinUnits ?? host.pricePerSessionCoinUnits ?? game.sessionPriceCoinUnits ?? sessionPriceCoinUnits;
        const hostShare = host.hostEarningsCoinUnitsPerSession ?? host.potentialHostEarningsCoinUnitsPerSession ?? pricePerSession;
        return <div className={`host-option ${index === 0 ? "best-host" : ""}`} key={host.installationId}>
        <div className="host-rank"><div className="host-icon"><MonitorPlay size={21}/></div><div><span className="host-badge">{index === 0 ? <><Zap size={13}/> BEST CONNECTION</> : `OPTION ${index + 1}`}</span><h3>{host.gpu}</h3><span className="muted">Hosted by {host.hostDisplayName || "Community host"} · {host.name}{host.ramGb ? ` · ${host.ramGb} GB RAM` : ""}</span></div></div>
        <div className="host-facts"><div><span>CONNECTION</span><strong className="quality-text"><Signal size={16}/> {host.connectionQuality || "Available"}</strong><small>{host.latencyMs === null || host.latencyMs === undefined ? "Measured on connect" : `${host.latencyMs} ms estimated`}</small></div><div><span>RELIABILITY SCORE</span><strong>{host.reliability === undefined ? "New host" : `${Math.round(host.reliability)}/100`}</strong><small>Based on session history</small></div><div><span>SESSION PRICE</span><strong>{freeForHost ? "Free" : `${coinAmount(pricePerSession, coinScale)} coins`}<em>{personalPlay ? " personal play" : " /session"}</em></strong>{!freeForHost && <small>Host receives {coinAmount(hostShare, coinScale)} coins after playback starts.</small>}</div></div>
        <button className={`button ${index === 0 ? "button-primary" : "button-secondary"} host-play`} onClick={() => onPlay(host)}>Play on this PC <ArrowRight size={17}/></button>
      </div>;
      })}
    </div>}
  </section></div>;
}

function Checkout({ game, host, onClose, onStarted, onOpenWallet, walletRevision, platformConfig, paymentConfigLoading, paymentConfigError, paymentConfigRetry }: { game: Game; host: Host; onClose: () => void; onStarted: (session: Session, playMode: PlayMode, personalFree: boolean) => void; onOpenWallet: () => void; walletRevision: number; platformConfig: PlatformPaymentConfig | null; paymentConfigLoading: boolean; paymentConfigError: string; paymentConfigRetry: () => Promise<void> }) {
  const { user } = useAuth();
  const [minutes, setMinutes] = useState<15 | 30 | 60>(30);
  const [playMode, setPlayMode] = useState<PlayMode>(savedPlayMode);
  const [coinBalanceUnits, setCoinBalanceUnits] = useState<number | null>(null);
  const [walletScale, setWalletScale] = useState<number>(100);
  const [walletLoading, setWalletLoading] = useState(true);
  const [walletError, setWalletError] = useState("");
  const [reviewQuote, setReviewQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [quoteNotice, setQuoteNotice] = useState("");
  const currentQuote = reviewQuote?.minutes === minutes ? reviewQuote : null;
  const privateGame = isPrivateGame(game);
  const personalFree = host.personalFree === true;
  const personalPlay = privateGame || personalFree;
  const isFree = personalPlay || isFreeSession(game, host);
  const paymentOptions = checkoutOptions(isFree, platformConfig);
  const coinScale = currentQuote?.coinScale ?? platformConfig?.coinScale ?? walletScale;
  const estimatedCoinUnits = isFree ? 0 : currentQuote?.amountCoinUnits ?? host.sessionPriceCoinUnits ??
    host.pricePerSessionCoinUnits ?? game.sessionPriceCoinUnits ?? platformConfig?.sessionPriceCoinUnits ?? DEFAULT_SESSION_PRICE_COIN_UNITS;
  const walletAction = checkoutWalletAction({ isFree, quoteConfirmed: currentQuote !== null, walletLoading, balanceCoinUnits: coinBalanceUnits, requiredCoinUnits: estimatedCoinUnits });
  const coinDisplay = (units: number) => coinAmount(units, coinScale);
  const refreshWallet = useCallback(async () => {
    if (isFree || !user?.id) { setWalletLoading(false); setCoinBalanceUnits(null); setWalletError(""); return; }
    setWalletLoading(true);
    setWalletError("");
    try {
      const wallet = await api<{ balanceCoinUnits: number; coinScale: number }>("/coins/wallet");
      setCoinBalanceUnits(wallet.balanceCoinUnits);
      setWalletScale(wallet.coinScale);
    } catch {
      setCoinBalanceUnits(null);
      setWalletError("We couldn’t check your coin balance.");
    } finally { setWalletLoading(false); }
  }, [isFree, user?.id]);
  useEffect(() => { void refreshWallet(); }, [refreshWallet, walletRevision]);

  function setAndSaveMode(mode: PlayMode) {
    setPlayMode(mode);
    try { savePlayMode(window.localStorage, mode); } catch { /* The current choice still applies to this session. */ }
  }

  async function startSession() {
    if (game.gameplayMode !== "offline") {
      setError("This game isn’t confirmed for offline play.");
      return;
    }
    if (!isFree && !paymentOptions.showCoins) {
      setError(paymentConfigLoading ? "Checking coin availability…" : "Coin play is unavailable right now.");
      return;
    }
    setBusy(true); setError(""); setQuoteNotice("");
    let sessionId: string | undefined;
    try {
      await api("/rtc/config");
      const reservation = await post<{ session: Session; quote: Quote }>("/sessions/reserve", { installationId: host.installationId, minutes });
      sessionId = reservation.session.id;
      const quote = reservation.quote;
      const quoteChanged = currentQuote !== null && (quote.coinPricingMode !== currentQuote.coinPricingMode ||
        quote.sessionPriceCoinUnits !== currentQuote.sessionPriceCoinUnits || quote.amountCoinUnits !== currentQuote.amountCoinUnits ||
        quote.hostShareBasisPoints !== currentQuote.hostShareBasisPoints);
      const needsQuoteReview = !currentQuote || quoteChanged;
      if (!isFree && needsQuoteReview) {
        await post(`/sessions/${sessionId}/end`); sessionId = undefined;
        setReviewQuote(quote);
        setQuoteNotice(`${currentQuote ? "The session price changed. Review the updated" : "Review the confirmed"} ${coinDisplay(quote.amountCoinUnits)}-coin session price before starting.`);
        return;
      }
      const result = isFree
        ? await post<{ session: Session }>(`/sessions/${sessionId}/payment/free`)
        : await post<{ session: Session }>(`/sessions/${sessionId}/payment/coins`);
      api<{ balanceCoinUnits: number; coinScale: number }>("/coins/wallet").then(wallet => { setCoinBalanceUnits(wallet.balanceCoinUnits); setWalletScale(wallet.coinScale); }).catch(() => {});
      onStarted(result.session, playMode, personalFree);
    } catch (cause) {
      if (sessionId) await post(`/sessions/${sessionId}/end`).catch(() => {});
      if (!isFree) void api<{ balanceCoinUnits: number; coinScale: number }>("/coins/wallet").then(wallet => { setCoinBalanceUnits(wallet.balanceCoinUnits); setWalletScale(wallet.coinScale); }).catch(() => {});
      setError(newSessionErrorMessage(cause, isFree));
    } finally { setBusy(false); }
  }

  return <div className="modal-backdrop" onMouseDown={onClose}><section className="checkout-modal surface" role="dialog" aria-modal="true" aria-label="Start game" onMouseDown={event => event.stopPropagation()}>
    <div className="checkout-top"><span className="eyebrow">READY TO PLAY?</span><button className="icon-button" onClick={onClose} aria-label="Close"><X size={21}/></button></div>
    <h2>{personalPlay ? "Play from your PC." : isFree ? "Play for free." : "One step to game time."}</h2><p className="muted">{isFree ? "Choose your play time. Your own PC is free to play." : "Choose a session length. The fixed session price is paid upfront."}</p>
    <div className="checkout-game"><span className="checkout-game-icon"><Gamepad2 size={22}/></span><div><strong>{game.title}</strong><span>{!(host.gpu || "").trim() || host.gpu.trim().toLowerCase() === "unknown" ? "Gaming PC" : host.gpu} · {host.connectionQuality || "Available connection"}</span></div></div>
    <div className="play-mode-picker" role="group" aria-label="Choose how you will play">
      <button type="button" className={playMode === "phone" ? "selected" : ""} aria-pressed={playMode === "phone"} onClick={() => setAndSaveMode("phone")}><Smartphone size={20}/><span><strong>Phone</strong><small>Touch controls · landscape recommended</small></span></button>
      <button type="button" className={playMode === "pc" ? "selected" : ""} aria-pressed={playMode === "pc"} onClick={() => setAndSaveMode("pc")}><MonitorPlay size={20}/><span><strong>PC</strong><small>Keyboard and mouse</small></span></button>
    </div>
    <div className="checkout-section-title"><span>PLAY TIME</span><span>{isFree ? "Free on your PC" : `${coinDisplay(currentQuote?.sessionPriceCoinUnits ?? estimatedCoinUnits)} coins/session`}</span></div>
    <div className="duration-options">{([15, 30, 60] as const).map(value => <button key={value} className={minutes === value ? "selected" : ""} onClick={() => { setMinutes(value); setReviewQuote(null); setError(""); setQuoteNotice(""); }}><strong>{value}</strong><span>min</span></button>)}</div>
    {isFree ? <div className="price-total"><span>Personal play</span><strong>Free</strong></div> : <div className="price-lines">
      {currentQuote ? <div><span>Fixed session price</span><strong>{coinDisplay(currentQuote.sessionPriceCoinUnits)} coins</strong></div> : <div><span>Fixed session price</span><strong>{coinDisplay(estimatedCoinUnits)} coins</strong></div>}
      <div className="price-total"><span>Pay upfront · {minutes}-minute session</span><strong>{coinDisplay(estimatedCoinUnits)} coins</strong></div>
      <small className="field-hint">The host receives the full session price after playback is confirmed. If the game never starts, your coins are refunded in full.</small>
    </div>}
    {error && <div className="inline-error" role="alert">{error}</div>}{quoteNotice && <div className="picker-summary" role="status">{quoteNotice}</div>}
      {(paymentOptions.showPlay || paymentOptions.showCoins) && <button className="button button-primary full checkout-pay" onClick={() => void startSession()} disabled={busy || (!isFree && currentQuote !== null && (walletLoading || coinBalanceUnits === null || coinBalanceUnits < estimatedCoinUnits))} title={!isFree && currentQuote !== null && coinBalanceUnits === null && !walletLoading ? "Wallet balance unavailable" : undefined}>{!isFree && <Coins size={17} />}{busy ? "Starting your session…" : isFree ? "Play from my PC" : currentQuote === null ? "Review session price" : walletLoading ? "Checking wallet…" : coinBalanceUnits === null ? "Wallet unavailable" : coinBalanceUnits < estimatedCoinUnits ? `Need ${coinDisplay(estimatedCoinUnits)} coins · balance ${coinDisplay(coinBalanceUnits)}` : `Pay ${coinDisplay(estimatedCoinUnits)} coins`}<ArrowRight size={19}/></button>}
      {walletAction === "retry" && <div className="picker-summary" role="alert"><span>{walletError || "Your wallet balance is unavailable."}</span><button className="button button-outline" type="button" onClick={() => void refreshWallet()} disabled={walletLoading}>Retry balance</button><button className="button button-outline" type="button" onClick={onOpenWallet}>Open wallet</button></div>}
      {walletAction === "open" && <div className="picker-summary" role="status"><span>Not enough coins for this session. New accounts receive 100 starter coins automatically; open your wallet to check your balance.</span><button className="button button-outline" type="button" onClick={onOpenWallet}>Open wallet</button></div>}
      {paymentOptions.paidPublic && !platformConfig && <div className={paymentConfigError ? "inline-error" : "picker-summary"} role={paymentConfigError ? "alert" : "status"}>{paymentConfigLoading ? "Checking coin availability…" : paymentConfigError ? <>Coin pricing could not be checked. Paid play is paused. <button className="button button-outline" type="button" onClick={() => void paymentConfigRetry()} disabled={paymentConfigLoading}>Retry</button></> : "Checking coin availability…"}</div>}
      {paymentOptions.paidPublic && platformConfig && !paymentOptions.showCoins && <div className="picker-summary" role="status">Coin play is unavailable for this game right now.</div>}
      {!isFree && <small className="field-hint" style={{ display: "block", textAlign: "center" }}>Ending early does not refund unused time. A full refund is issued if the game never starts.</small>}
      {isFree && <p className="checkout-note"><ShieldCheck size={15}/>{privateGame ? "Only your account can launch this game." : "Your own PC is free for you to play."}</p>}
  </section></div>;
}

export default function HomePage() {
  const { user, loading: authLoading, logout } = useAuth();
  const [games, setGames] = useState<Game[]>([]);
  const [personalGames, setPersonalGames] = useState<Game[]>([]);
  const [personalLoadError, setPersonalLoadError] = useState("");
  const [personalLoadedFor, setPersonalLoadedFor] = useState<string | null>(null);
  const [personalRevision, setPersonalRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [selectedGame, setSelectedGame] = useState<Game | null>(null);
  const [selectedHost, setSelectedHost] = useState<Host | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const [walletRevision, setWalletRevision] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [pendingHost, setPendingHost] = useState<Host | null>(null);
  const [player, setPlayer] = useState<{ session: Session; game: Game; playMode: PlayMode; personalFree: boolean } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [platformConfig, setPlatformConfig] = useState<PlatformPaymentConfig | null>(null);
  const [paymentConfigLoading, setPaymentConfigLoading] = useState(true);
  const [paymentConfigError, setPaymentConfigError] = useState("");
  const paymentConfigRevision = useRef(0);
  const catalogRevision = useRef(0);
  const previousUserId = useRef<string | null | undefined>(undefined);

  const loadGames = useCallback(async () => {
    const revision = ++catalogRevision.current;
    try {
      const result = await api<{ games: Game[] }>("/games");
      if (revision === catalogRevision.current) {
        setGames(result.games.filter(game => game.gameplayMode === "offline")); setLoadError("");
      }
    }
    catch (cause) { if (revision === catalogRevision.current) setLoadError(cause instanceof Error ? cause.message : "Could not load games."); }
    finally { if (revision === catalogRevision.current) setLoading(false); }
  }, []);
  useEffect(() => {
    const refreshVisible = () => { if (document.visibilityState === "visible") void loadGames(); };
    void loadGames();
    const refresh = window.setInterval(refreshVisible, 10000);
    window.addEventListener("focus", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      window.clearInterval(refresh);
      window.removeEventListener("focus", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [loadGames]);
  const loadPlatformConfig = useCallback(async () => {
    const revision = ++paymentConfigRevision.current;
    setPaymentConfigLoading(true); setPaymentConfigError("");
    try {
      const config = await api<PlatformPaymentConfig>("/platform/config");
      if (!Number.isSafeInteger(config.coinScale) || config.coinScale <= 0 || typeof config.coinsEnabled !== "boolean") throw new Error("Coin settings were incomplete.");
      if (revision === paymentConfigRevision.current) setPlatformConfig(config);
    } catch (cause) {
      if (revision === paymentConfigRevision.current) { setPlatformConfig(null); setPaymentConfigError(cause instanceof Error ? cause.message : "Could not check coin availability."); }
    } finally { if (revision === paymentConfigRevision.current) setPaymentConfigLoading(false); }
  }, []);
  useEffect(() => { void loadPlatformConfig(); }, [loadPlatformConfig]);
  useLayoutEffect(() => {
    const nextUserId = user?.id ?? null;
    const oldUserId = previousUserId.current;
    previousUserId.current = nextUserId;
    if (oldUserId !== undefined && oldUserId !== nextUserId && oldUserId !== null) {
      setPersonalGames([]); setPersonalLoadError(""); setSelectedGame(null); setSelectedHost(null);
      setPendingHost(null); setPlayer(null); setAuthOpen(false); setWalletOpen(false); setHistoryOpen(false); setRecoveryOpen(false); setMenuOpen(false);
    }
  }, [user?.id]);
  useEffect(() => {
    if (!user) { setPersonalGames([]); setPersonalLoadError(""); setPersonalLoadedFor(null); return; }
    let current = true;
    const load = () => void api<{ games: Game[] }>("/me/games")
      .then(result => { if (current) { setPersonalGames(result.games.filter(game => game.gameplayMode === "offline")); setPersonalLoadError(""); } })
      .catch(cause => { if (current) setPersonalLoadError(cause instanceof Error ? cause.message : "Could not load your games."); })
      .finally(() => { if (current) setPersonalLoadedFor(user.id); });
    setPersonalGames([]); setPersonalLoadError(""); setPersonalLoadedFor(null);
    load(); const refresh = window.setInterval(load, 20000);
    return () => { current = false; window.clearInterval(refresh); };
  }, [user?.id, personalRevision]);
  useEffect(() => { if (!notice) return; const timer = window.setTimeout(() => setNotice(""), 5000); return () => window.clearTimeout(timer); }, [notice]);

  const visiblePersonalGames = useMemo(() => user && personalLoadedFor === user.id
    ? personalGames.filter(game => game.gameplayMode === "offline" && game.libraryHidden !== true) : [], [user?.id, personalLoadedFor, personalGames]);
  const { accountGames: accountLibraryGames, communityGames } = useMemo(() => selectLibraryViews(games, visiblePersonalGames, Boolean(user)), [games, visiblePersonalGames, user?.id]);
  const libraryLoading = loading || authLoading;
  const filteredAccountGames = useMemo(() => accountLibraryGames
    .filter(game => game.title.toLowerCase().includes(query.trim().toLowerCase())), [accountLibraryGames, query]);
  const filtered = useMemo(() => communityGames
    .filter(game => game.title.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => b.availableHosts - a.availableHosts), [communityGames, query]);
  const liveCount = communityGames.length;
  const quickGames = communityGames.slice(0, 3);

  function chooseHost(host: Host) {
    if (!user) { setPendingHost(host); setAuthOpen(true); return; }
    setSelectedHost(host);
  }

  async function authSuccess() {
    if (!pendingHost || !selectedGame) return;
    const game = selectedGame;
    const previousInstallationId = pendingHost.installationId;
    setPendingHost(null);
    try {
      const result = await api<{ hosts: Host[] }>(`/games/${encodeURIComponent(game.id)}/hosts`);
      const refreshedHost = result.hosts.find(host => host.installationId === previousInstallationId) ?? result.hosts[0];
      if (refreshedHost) setSelectedHost(refreshedHost);
      else setNotice("That PC is no longer available. Choose another host.");
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : "Could not refresh available PCs after sign in.");
    }
  }

  return <>
    <div className="site-wrap">
      <header className="site-header"><Link href="/" className="brand" aria-label="P2Playr home"><span className="brand-mark"><Gamepad2 size={21}/></span><span>P2Playr</span></Link><nav><Link href="/" className="nav-active">Offline games</Link><Link href="/host">Host a PC</Link></nav><div className="header-right"><span className="header-live"><span className="live-dot"/>{liveCount > 0 ? `${liveCount} ${liveCount === 1 ? "game" : "games"} ready` : "No hosts online"}</span>{authLoading ? <span className="account-skeleton"/> : user ? <div className="account-wrap"><button className="account-button" onClick={() => setMenuOpen(current => !current)}><UserRound size={16}/><span>{user.name.split(" ")[0]}</span><ChevronDown size={14}/></button>{menuOpen && <div className="account-menu surface"><span>{user.email}</span><button onClick={() => { setWalletOpen(true); setMenuOpen(false); }}><Coins size={15}/> Coins & transfers</button><button onClick={() => { setHistoryOpen(true); setMenuOpen(false); }}><Clock3 size={15}/> Play history</button><button onClick={() => { setRecoveryOpen(true); setMenuOpen(false); }}><LockKeyhole size={15}/> Account recovery code</button><Link href="/host" onClick={() => setMenuOpen(false)}>Host dashboard</Link><button onClick={() => { void logout(); setMenuOpen(false); }}>Sign out</button></div>}</div> : <button className="button button-outline sign-in" onClick={() => setAuthOpen(true)}>Sign in <ArrowRight size={16}/></button>}</div></header>

      <main className="home-main">
        <section className="hero"><div className="hero-copy"><span className="eyebrow hero-eyebrow"><span className="eyebrow-line"/> OFFLINE PC GAMES</span><h1>Play offline PC<br/><em>games anywhere.</em></h1><p>Play on your phone or PC browser; you don’t need to own a gaming PC. Games run from community Windows PCs. Steam or EA may need an initial sign-in; games that require online servers aren’t supported.</p><div className="hero-search"><Search size={22}/><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search offline games…" aria-label="Search games"/>{query && <button onClick={() => setQuery("")} aria-label="Clear search"><X size={18}/></button>}<span className="search-shortcut">EXPLORE</span></div><div className="hero-quick"><span className="eyebrow">{liveCount ? "READY NOW" : "WAITING FOR HOSTS"}</span>{quickGames.map(game => <button key={game.id} onClick={() => setSelectedGame(game)}>{game.title}<span>{game.availableHosts ? `${game.availableHosts} PC ready` : "View game"}</span><ArrowRight size={14}/></button>)}</div></div><div className="hero-visual" aria-hidden="true"><div className="visual-orbit orbit-one"/><div className="visual-orbit orbit-two"/><div className="visual-monitor"><div className="visual-screen"><div className="visual-horizon"/><div className="visual-sun"/><div className="visual-mountain mountain-back"/><div className="visual-mountain mountain-front"/><span className="screen-chip"><span className="live-dot"/> STREAMING</span></div><div className="visual-monitor-stand"/></div><div className="floating-controller"><Gamepad2 size={54} strokeWidth={1.5}/></div><div className="visual-stat"><Signal size={15}/><span>LIVE GAME STREAM</span></div></div></section>

        <section className="catalog" id="games"><div className="section-heading"><div><span className="eyebrow">PLAYABLE GAMES</span><h2>{query ? "Search results" : "Offline PC games"}</h2><p>{query ? `Games matching “${query}”` : user ? "Community games are open to every account. Your private games appear only for you." : "Browse games shared by the community. Sign in when you’re ready to book a PC."}</p></div><div className="catalog-count"><SlidersHorizontal size={15}/>{libraryLoading ? "Loading games…" : `${filtered.length} ${filtered.length === 1 ? "game" : "games"}`}</div></div>
          {libraryLoading ? <div className="game-grid" aria-label="Loading offline games"><div className="game-card-skeleton"/><div className="game-card-skeleton"/><div className="game-card-skeleton"/></div> : filtered.length ? <div className="game-grid">{filtered.map((game, index) => <GameCard key={game.id} game={game} index={index} coinScale={platformConfig?.coinScale ?? 100} sessionPriceCoinUnits={platformConfig?.sessionPriceCoinUnits ?? DEFAULT_SESSION_PRICE_COIN_UNITS} onClick={() => setSelectedGame(game)}/>)}</div> : loadError ? <div className="catalog-empty"><Wifi size={30}/><h3>Couldn’t load community games</h3><p>{loadError}</p><button className="button button-secondary" onClick={() => void loadGames()}>Try again</button></div> : query ? <div className="catalog-empty"><Search size={30}/><h3>No matching community games</h3><p>Try another search or browse all games.</p><button className="button button-secondary" onClick={() => setQuery("")}>Show all games</button></div> : <div className="catalog-empty"><MonitorPlay size={30}/><h3>No hosted games available right now</h3><p>{accountLibraryGames.length ? "Your account games are shown above. In the Host app, test and share a game, then keep hosting on." : "Games appear automatically when a host shares a tested game and their PC is online and free. You do not need your own gaming PC to play."}</p>{!user && <button className="button button-primary" onClick={() => setAuthOpen(true)}>Sign in to book a PC <ArrowRight size={16}/></button>}</div>}
        </section>

        {user && <section className="private-library" id="my-pc"><div className="private-library-head"><div><span className="eyebrow">GAMES ON YOUR ACCOUNT</span><h2>Your PC games</h2><p>Your private and currently unavailable games are shown here. Tested, shared games appear below when their host PC is ready.</p></div>{accountLibraryGames.length > 0 && <Link href="/host#personal-games" className="button button-outline">Manage games <ArrowRight size={16}/></Link>}</div>
          {personalLoadError ? <div className="account-library-error" role="alert"><span>Could not load the games linked to this account: {personalLoadError}</span><button className="button button-outline" onClick={() => setPersonalRevision(current => current + 1)}>Try again</button></div>
            : personalLoadedFor !== user.id ? <div className="game-grid account-library-loading" aria-label="Loading your PC games"><div className="game-card-skeleton"/><div className="game-card-skeleton"/></div>
              : accountLibraryGames.length > 0 && filteredAccountGames.length > 0 ? <div className="game-grid">{filteredAccountGames.map((game, index) => <GameCard key={game.id} game={game} index={index} coinScale={platformConfig?.coinScale ?? 100} sessionPriceCoinUnits={platformConfig?.sessionPriceCoinUnits ?? DEFAULT_SESSION_PRICE_COIN_UNITS} onClick={() => setSelectedGame(game)}/>)}</div>
                : accountLibraryGames.length > 0 && query ? <div className="private-library-empty">No account games match “{query}”.</div>
                : <div className="private-library-empty"><MonitorPlay size={20}/><span>No unavailable games on this account. Play any ready community game below, or manage your games in the Host dashboard.</span></div>}
        </section>}

        <section className="how-panel"><div><span className="eyebrow">HOW IT WORKS</span><h2>From search to play,<br/><em>just like that.</em></h2></div><div className="steps"><div><span>01</span><Search size={22}/><strong>Find your game</strong><p>Browse compatible offline PC games.</p></div><div><span>02</span><Signal size={22}/><strong>Choose a host</strong><p>Community play costs 5 coins per session. Your own PC is free.</p></div><div><span>03</span><Gamepad2 size={22}/><strong>Play in your browser</strong><p>Stream the host PC’s game to your device.</p></div></div></section>
        <section className="host-callout"><div className="host-callout-glow"/><div><span className="eyebrow">OWN A GAMING PC?</span><h2>Host offline PC<br/>games on your PC.</h2><p>Download the Windows Host app, choose a compatible game and click Test & share, then start hosting. Players can join from a phone or PC browser.</p><div className="host-hero-actions"><a href="/downloads/P2PlayrHostSetup.exe" download className="button button-primary">Download Host for Windows <ArrowRight size={18}/></a><Link href="/host" className="button button-outline">Host setup steps</Link></div></div><div className="earn-card"><span className="earn-card-icon"><MonitorPlay size={22}/></span><span>YOUR PC</span><strong>Ready to host.</strong><div><span>YOU CONTROL</span><b>Games · Availability</b></div></div></section>
      </main>
      <footer className="site-footer"><Link href="/" className="brand" aria-label="P2Playr home"><span className="brand-mark"><Gamepad2 size={18}/></span><span>P2Playr</span></Link><span>Offline PC games hosted by the community.</span><Link href="/host">Host offline games <ArrowUpRight size={14}/></Link></footer>
    </div>
    {selectedGame && !selectedHost && <HostPicker game={selectedGame} onClose={() => setSelectedGame(null)} onPlay={chooseHost} coinScale={platformConfig?.coinScale ?? 100} sessionPriceCoinUnits={platformConfig?.sessionPriceCoinUnits ?? DEFAULT_SESSION_PRICE_COIN_UNITS}/>}
    {selectedGame && selectedHost && !player && <Checkout game={selectedGame} host={selectedHost} platformConfig={platformConfig} paymentConfigLoading={paymentConfigLoading} paymentConfigError={paymentConfigError} paymentConfigRetry={loadPlatformConfig} walletRevision={walletRevision} onOpenWallet={() => setWalletOpen(true)} onClose={() => setSelectedHost(null)} onStarted={(session, playMode, personalFree) => { setPlayer({ session, game: selectedGame, playMode, personalFree }); setSelectedHost(null); setSelectedGame(null); }}/>}
    {authOpen && <AuthModal onClose={() => { setAuthOpen(false); setPendingHost(null); }} onSuccess={authSuccess}/>}
    {walletOpen && <WalletModal onClose={() => { setWalletOpen(false); setWalletRevision(current => current + 1); }}/>}
    {historyOpen && <SessionHistoryModal onClose={() => setHistoryOpen(false)}/>}
    {recoveryOpen && <RecoveryCodeModal onClose={() => setRecoveryOpen(false)}/>}
    {player && <PlayerStage session={player.session} gameTitle={player.game.title} playMode={player.playMode} personalFree={player.personalFree} onReturn={() => { setPlayer(null); void loadGames(); }} onSwitchHost={() => { setSelectedGame(player.game); setPlayer(null); }}/ >}
    {notice && <div className="toast"><Check size={17}/>{notice}</div>}
  </>;
}
