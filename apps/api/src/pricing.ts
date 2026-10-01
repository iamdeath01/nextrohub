/** All money values are integer paise. The quote is frozen when a reservation is made. */
export function pricePerHourPaise(basePaise: number, recentDemand: number): number {
  if (!Number.isInteger(basePaise) || basePaise < 1000 || basePaise > 5000) {
    throw new Error("Base hourly price must be ₹10–₹50");
  }
  const demand = Math.max(0, Math.floor(recentDemand));
  const multiplierBasisPoints = Math.min(12_000, 10_000 + demand * 500);
  return Math.round((basePaise * multiplierBasisPoints) / 10_000);
}

export function prepaidAmountPaise(hourlyPaise: number, minutes: number): number {
  if (![15, 30, 60].includes(minutes)) throw new Error("Reservation must be 15, 30, or 60 minutes");
  return Math.ceil((hourlyPaise * minutes) / 60);
}

export function usageChargePaise(hourlyPaise: number, activeSeconds: number, prepaidPaise: number): number {
  if (activeSeconds <= 0) return 0;
  return Math.min(prepaidPaise, Math.max(1, Math.round((hourlyPaise * activeSeconds) / 3600)));
}

/** Provider transfers and refunds have a ₹1 minimum; tiny amounts favor the player. */
export function settleUsagePaise(hourlyPaise: number, activeSeconds: number, prepaidPaise: number, hostFault: boolean): { charge: number; refund: number } {
  if (hostFault || prepaidPaise === 0) return { charge: 0, refund: prepaidPaise };
  let charge = usageChargePaise(hourlyPaise, activeSeconds, prepaidPaise);
  if (charge > 0 && charge < 100) charge = 0;
  let refund = prepaidPaise - charge;
  if (refund > 0 && refund < 100) { refund = 100; charge = prepaidPaise - refund; }
  return { charge, refund };
}
