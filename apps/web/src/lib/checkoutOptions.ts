export type PlatformPaymentConfig = {
  coinScale: number;
  coinsEnabled: boolean;
  coinPricingMode?: "fixed_per_session";
  sessionPriceCoinUnits?: number;
  /** @deprecated Community play now uses fixed session pricing. */
  freePlayEnabled?: boolean;
};

export const DEFAULT_SESSION_PRICE_COIN_UNITS = 500;

export type CheckoutOptions = {
  paidPublic: boolean;
  showPlay: boolean;
  showCoins: boolean;
  primary: "play" | "coins" | null;
};

export function checkoutOptions(
  isPersonalFree: boolean,
  config: PlatformPaymentConfig | null,
): CheckoutOptions {
  const paidPublic = !isPersonalFree;
  if (!paidPublic) return { paidPublic: false, showPlay: true, showCoins: false, primary: "play" };
  if (!config) return { paidPublic: true, showPlay: false, showCoins: false, primary: null };
  const showCoins = config.coinsEnabled && config.coinPricingMode === "fixed_per_session" &&
    Number.isSafeInteger(config.sessionPriceCoinUnits) && (config.sessionPriceCoinUnits ?? 0) > 0;
  return {
    paidPublic: true,
    showPlay: false,
    showCoins,
    primary: showCoins ? "coins" : null,
  };
}
