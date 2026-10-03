/** 100 centicoins = 1 displayed coin. Coin units never represent cash. */
export const COIN_DISPLAY_SCALE = 100;

/** Automatic signup balance, stored as centicoins. */
export const STARTER_COIN_UNITS = 10_000;

/** Designated launch owner receives at least 9,999 displayed coins. */
export const OWNER_LAUNCH_EMAIL = "upgratesleet704@gmail.com";
export const OWNER_LAUNCH_BALANCE_UNITS = 999_900;

export function ownerSignupCoinBonusUnits(email: string): number {
  return email.trim().toLowerCase() === OWNER_LAUNCH_EMAIL
    ? OWNER_LAUNCH_BALANCE_UNITS - STARTER_COIN_UNITS : 0;
}

/** Compatibility adapter for old coin rows stored in *_paise columns. */
export function paiseToCoinUnits(paise: number): number {
  if (!Number.isSafeInteger(paise) || paise < 0) throw new Error("Paise must be a non-negative safe integer");
  // Historical coin rows were stored as centicoins in paise-named columns.
  return paise;
}

export function validCoinUnits(amount: unknown): amount is number {
  return typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0 && amount <= 1_000_000_000;
}
