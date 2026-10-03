# P2Playr coin pilot: operator guide

This guide describes the coin pilot API contract and operating limits. The operational figures below are from a read-only production verification captured on October 2, 2026; balances and readiness can change, so operators must check the live reconciliation endpoint before issuing invitations.

## Issue a starter invitation

Starter coins are invitation-only; registration does not grant them automatically. Each valid invitation grants **30 coins** to one account whose saved email matches the invited address. The API does not send or verify email. Confirm eligibility and control of the address through the pilot's approved process, then deliver the invitation privately to that address.

Use the authorized admin client to send:

```http
POST https://p2playr.com/admin/coin-invites
x-admin-token: <read at runtime from the approved secret store>
Content-Type: application/json
```

```json
{
  "email": "participant@example.org",
  "reason": "University pilot participant",
  "idempotencyKey": "<new UUID for this invitation>",
  "expiresInHours": 168
}
```

`reason` is required (8–240 characters). `expiresInHours` is optional, defaults to 168 hours, and must be from 1 to 720. Use one new UUID per invitation; reuse that UUID only to retry the same request. The endpoint accepts no amount field: an invitation always grants 3,000 coin units, or 30 coins at the 100-units-per-coin scale.

On the first successful issue, the response includes `inviteCode`, `inviteUrl`, `inviteId`, `amountCoinUnits`, `currency`, `coinScale`, `expiresAt`, and `issued: true`. The code and URL are returned once. A replay with the same idempotency key returns `issued: false` and no code; the API cannot recover a lost code. Revoke an unclaimed invitation with `POST /admin/coin-invites/:id/revoke`, then issue a replacement with a new UUID. The list endpoint is `GET /admin/coin-invites`; it does not reveal codes.

Treat `inviteUrl` as a bearer secret. Send it only to the approved invitee and do not put it in tickets, analytics, shared logs, or public posts. The URL carries the code in its `#invite=` fragment, which browsers do not send in page requests. After sign-in, the web app submits the code to authenticated `POST /coins/invites/redeem` as `{ "code": "…" }`.

The redemption endpoint requires the account email to match the invited email. An invitation can be claimed once; an account can claim one starter invitation. Repeating the same claim as the same account returns the existing grant rather than issuing another. A different account, a mismatched email, an expired or revoked code, or a second claim is rejected. These checks limit duplicate claims, but they do not prove a participant's real-world identity or replace eligibility review; the API itself does not deliver or verify email.

## Supply and reconciliation

One coin is 100 integer coin units. In the October 2, 2026 read-only production verification snapshot, all **12 migrations** were applied, row-level security was enabled on **18 of 18 tables**, and coin reconciliation passed. The verified supply was **3,000 coins total**: one prior grant accounted for **20 coins** in user balances, **2,980 coins** remained in the treasury, and there were **no outstanding reservation holds** or supply discrepancy. This is a dated snapshot, not a permanent balance; grants, charges, refunds, and returned fees change it.

At that snapshot, 2,980 treasury coins could fund 99 full 30-coin invitations with 10 coins left over. This is the grant capacity before platform fees return to the treasury. The fee share from paid sessions is credited back to the treasury and can fund later grants; it does not create new total supply. Before and after an issuance window, an authorized operator should check the current production `GET /admin/coins/reconciliation`. Confirm `reconciles: true` and compare `totalSupplyCoinUnits`, `seedCoinUnits`, `treasuryBalanceCoinUnits`, and `outstandingReservationCoinUnits`. Use the current response for issuance decisions; the October 2 snapshot is historical evidence only.

Starter coins are not cash. There is no cash purchase, top-up, UPI payment, cash payout, or conversion to INR or another currency.

## Pricing, refunds, and the host split

Shared sessions cost 5 coins (500 units) regardless of whether the player reserves 15, 30, or 60 minutes. The reservation holds this amount from the player's wallet. After confirmed playback and successful settlement, the player pays the full 5 coins and the host receives all 5 coins. There is no platform fee. If playback never becomes ready or the host is at fault, the player receives the full hold back and the host earns nothing. Personal play on the player's own PC remains free.

The API defaults to `COIN_PRICING_MODE=fixed_per_session` and
`COIN_SESSION_PRICE_UNITS=500`. `FREE_PLAY_ENABLED` is deprecated and ignored,
including when set to `true`. Existing coin sessions with no stored pricing mode
keep the hourly rate already locked for them; new reservations use the fixed
session price. See [COIN_PRICING.md](COIN_PRICING.md) for the response fields
and deployment settings.

## Game reference review

Reference values are set by an authorized operator through `POST /admin/games/:id/reference-price` with `gameReferencePriceCoinUnits` (an integer or `null`) and a `reason` of at least eight characters. They remain audit metadata and do not affect the fixed session price. Do not describe a reference value as a store price or cash value.
