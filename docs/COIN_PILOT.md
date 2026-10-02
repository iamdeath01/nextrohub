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

The server's quote is the price to show before a paid session. Host base rates are 10–50 coins per hour. A game reference is an **operator-reviewed internal coin benchmark** used only to derive a bounded game-value multiplier; it is not an actual Steam, Epic, or other store price and is not charged directly. Never copy a current store price into this field or describe it as a store-price match.

The server adds 1% per 25 reference coins, up to a 25% game-value multiplier. It also adds 5% for each paid coin reservation measured in the preceding 15 minutes, up to 20% demand adjustment. Null or zero game reference adds no game-value adjustment; the host base rate remains the floor. Together these caps bound the hourly rate to at most 1.5 times the host base rate. The server returns the component values and reservation count in the quote, rounds to integer coin units, and locks the quote for that reservation. Later demand changes do not reprice an existing reservation or session.

Demand counts active paid coin reservations that occupy host capacity and finalized sessions with a positive coin charge. Fully refunded sessions that never played, zero-charge finalized sessions, and failed sessions do not raise later quotes. The catalog, host list, host dashboard, and reservation quote use this same rule.

For a **10-coin reservation** that ends after **3 coins** of play, the player receives 7 unused coins back. Of the 3-coin charge, the host receives 2.70 coins and the treasury receives 0.30 coins. For a full 30-coin charge, the host receives 27 coins and the treasury receives 3 coins. The host share is 90% and the platform fee is the exact remainder (10%); integer rounding is done in coin units. If the host is at fault, the session charge is zero and the reserved amount is refunded. Unused reservation value is returned to the player's wallet when a session ends.

## Game reference review

Reference values are set by an authorized operator through `POST /admin/games/:id/reference-price` with `gameReferencePriceCoinUnits` (an integer or `null`) and a `reason` of at least eight characters. Use a consistent internal benchmark, record the basis in the reason, and review changes before applying them. The benchmark is not a storefront lookup, quote, or cash value; demand uses measured paid reservations in the previous 15 minutes, not store popularity or an external estimate.
