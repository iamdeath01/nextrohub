/** 100 centicoins = 1 displayed coin. Coin units never represent cash. */
export const COIN_DISPLAY_SCALE = 100;

/** Automatic signup balance, stored as centicoins. */
export const STARTER_COIN_UNITS = 10_000;

/** Compatibility adapter for old coin rows stored in *_paise columns. */
export function paiseToCoinUnits(paise: number): number {
  if (!Number.isSafeInteger(paise) || paise < 0) throw new Error("Paise must be a non-negative safe integer");
  // Historical coin rows were stored as centicoins in paise-named columns.
  return paise;
}

export function validCoinUnits(amount: unknown): amount is number {
  return typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0 && amount <= 1_000_000_000;
}
