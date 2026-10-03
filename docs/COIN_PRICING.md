# Coin pricing policy

Shared game sessions use a flat **5 coins** (500 coin units) per session. The
selected 15, 30, or 60 minute duration does not change the price. Each
reservation locks the configured amount as a player hold.

After the player confirms playback and the session settles successfully, the
player is charged the full hold and the host receives all 5 coins. No platform
fee is taken. If playback never becomes ready or the host is at fault, the full
hold is refunded and the host earns nothing. A player using their own PC keeps
the existing free personal-play path and cannot earn coins from that session.

## Configuration

The API defaults to `COIN_PRICING_MODE=fixed_per_session` and
`COIN_SESSION_PRICE_UNITS=500`. Render sets both values explicitly in
`render.yaml`. The API currently supports only `fixed_per_session`; it rejects
an unsupported mode during startup. `FREE_PLAY_ENABLED` is a deprecated legacy
setting and is ignored, including when it is set to `true`. Use the explicit
coin pricing variables to configure shared sessions.

The `/platform/config` response reports `coinPricingMode` and
`sessionPriceCoinUnits`; `freePlayEnabled` is always false. `/games`,
`/me/games`, and `/games/:gameId/hosts` report `coinPricingMode` and
`sessionPriceCoinUnits` for the listed game. Host rows additionally include
`pricePerSessionCoinUnits`, `hostEarningsCoinUnitsPerSession`, and
`potentialHostEarningsCoinUnitsPerSession`. A logged-in player viewing their
own PC sees `ownComputerFree: true` and a zero host session price. Legacy
per-hour price and earning fields remain present as zero. Shared game rows keep
`isDemoFree: false`; own-PC availability belongs to the selected host, not the
shared game.

A reservation quote reports `coinPricingMode`, `sessionPriceCoinUnits`, and
`amountCoinUnits`; the latter is the actual amount held (500 for shared play
and zero for own-PC play). The session reports `coinPricingMode`,
`sessionPriceCoinUnits`, `ownComputerFree`, and `isDemoFree` so the client can
show the locked outcome. For shared play, `isDemoFree` is false even when a
legacy game record was marked as a demo.

Each session stores its pricing mode and reserved coin units. Existing sessions
with no pricing mode keep their locked legacy hourly settlement behavior. The
database migration checks that fixed-price settlements either charge the full
hold and pay it to a different PC owner after confirmed playback, or refund the
full hold with no earning. Existing deferred ledger and balance constraints
remain active.
