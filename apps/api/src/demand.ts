/**
 * A paid coin reservation measures demand while it can occupy host capacity.
 * Once finalized, only actual billed usage counts. Fully refunded no-play
 * sessions and failed sessions must not be usable to inflate later quotes.
 * All demand SQL uses the `s` sessions alias so each quote path shares this rule.
 */
export const PAID_COIN_DEMAND_PREDICATE = `s.status <> 'failed' AND (
  s.status IN ('payment_confirmed','host_connected','game_launched','player_connected','active') OR
  coalesce(s.charge_coin_units,0) > 0
)`;
