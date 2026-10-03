export type PlatformPaymentConfig = {
  coinScale: number;
  coinsEnabled: boolean;
  freePlayEnabled?: boolean;
};

export type CheckoutOptions = {
  paidPublic: boolean;
  showPlay: boolean;
  showCoins: boolean;
  primary: "play" | "coins" | null;
};

export function checkoutOptions(
  isPersonalPrivate: boolean,
  isDemoFree: boolean,
  config: PlatformPaymentConfig | null,
): CheckoutOptions {
  const paidPublic = !isPersonalPrivate && !isDemoFree;
  if (!paidPublic) return { paidPublic: false, showPlay: true, showCoins: false, primary: "play" };
  if (!config) return { paidPublic: true, showPlay: false, showCoins: false, primary: null };
  const showCoins = config.coinsEnabled;
  return {
    paidPublic: true,
    showPlay: false,
    showCoins,
    primary: showCoins ? "coins" : null,
  };
}
