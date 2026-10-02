export type CheckoutWalletAction = "retry" | "open" | null;

export function checkoutWalletAction(options: {
  isFree: boolean;
  quoteConfirmed: boolean;
  walletLoading: boolean;
  balanceCoinUnits: number | null;
  requiredCoinUnits: number;
}): CheckoutWalletAction {
  if (options.isFree || !options.quoteConfirmed || options.walletLoading) return null;
  if (options.balanceCoinUnits === null) return "retry";
  return options.balanceCoinUnits < options.requiredCoinUnits ? "open" : null;
}
