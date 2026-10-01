export type PlatformPaymentConfig = {
  coinScale: number;
  coinsEnabled: boolean;
  cashCheckoutEnabled: boolean;
};

export type CheckoutOptions = {
  paidPublic: boolean;
  showPlay: boolean;
  showCash: boolean;
  showCoins: boolean;
  primary: "play" | "cash" | "coins" | null;
};

export function checkoutOptions(
  isPersonalPrivate: boolean,
  isDemoFree: boolean,
  config: PlatformPaymentConfig | null,
): CheckoutOptions {
  const paidPublic = !isPersonalPrivate && !isDemoFree;
  if (!paidPublic) return { paidPublic: false, showPlay: true, showCash: false, showCoins: false, primary: "play" };
  if (!config) return { paidPublic: true, showPlay: false, showCash: false, showCoins: false, primary: null };
  const showCash = config.cashCheckoutEnabled;
  const showCoins = config.coinsEnabled;
  return {
    paidPublic: true,
    showPlay: false,
    showCash,
    showCoins,
    primary: showCash ? "cash" : showCoins ? "coins" : null,
  };
}
