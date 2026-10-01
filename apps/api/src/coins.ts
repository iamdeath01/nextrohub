/** 100 centicoins = 1 displayed coin. Values are integer centicoins and have no cash value. */
export const COIN_DISPLAY_SCALE = 100;

export function paiseToCoinUnits(paise: number): number {
  if (!Number.isSafeInteger(paise) || paise < 0) throw new Error("Paise must be a non-negative safe integer");
  // Keep the existing locked host quote, with ₹1 represented by 100 internal units.
  return paise;
}

export function validCoinUnits(amount: unknown): amount is number {
  return typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0 && amount <= 1_000_000_000;
}
