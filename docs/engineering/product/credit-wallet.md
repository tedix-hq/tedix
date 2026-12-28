---
summary: "Credit wallet invariants: pricing, holds, settlement, retries, own-key calls and what must fail closed"
read_when:
  - Changing how a model call, tool run or service operation is admitted or charged
  - Changing the organization wallet, the credit pool, caps or pay-as-you-go
  - Investigating a duplicate, missing or quarantined charge
title: "Credit wallet"
description: "How Tedix holds, settles and protects organization credits"
---

# Credit wallet

What customers see is in [Credits, plans and usage](../../public/credits-and-billing.md).
This page keeps the billing rules that span several files.

## Two places admit spend

- The **credit pool** in core Postgres
  (`packages/db/src/queries/billing/credit-pool.ts`) owns included credits,
  top-ups, pay-as-you-go room and tedi and member caps. Voice and service
  operations reserve against it directly.
- The **organization wallet** (`apps/mcp/src/billing-wallet.ts`, one Durable
  Object per organization) admits model calls and Code Mode runs. It checks a
  pool snapshot, cached for up to a minute, minus its own unflushed charges and
  live holds. An alarm posts settled model calls to the pool.

Voice and service operations cannot see the wallet's holds and unflushed
charges. Both paths can reserve the last available credits. At settlement,
the pool locks the organization account and counts charges already posted for
the same billing period. It records all usage but sends only whole credits that
fit under the remaining pay-as-you-go cap to the meter. Tedix absorbs the rest.

## Pricing

- One credit is EUR 0.01. An AI call costs its provider cost in USD, converted
  at the rate pinned on the plan version, times two, rounded up once per call
  (`packages/api-contract/src/utils/credit-pricing.ts`). A hold keeps its rate
  until it settles.
- `inputTokens` includes cache reads and writes. `computeCostMicros` prices each
  token in exactly one bucket and returns no price when the cache counts exceed
  the input. A provider adapter must normalize its counters to that shape first.
- Missing pricing is never zero. Admission refuses with `pricing_unavailable`.
  Workers AI is the exception: AI Gateway reports its cost, so an unpriced
  model gets a small fixed hold. Usage that cannot be priced at settlement is
  quarantined.

## Hold, settle, release

- The wallet's limit check and its insert run without an `await` between them.
  Adding one lets two calls spend the same last credit.
- Settlement replaces the hold with the actual cost, also when that is higher
  than the hold. An ended call's own usage report only shrinks the hold; the
  Gateway log settles it.
- An expired hold frees its credits but can still settle while the wallet keeps
  it. The wallet's alarm deletes unsettled holds that expired more than 48 hours
  ago. That is a cleanup threshold, not a cutoff: a late Gateway log still
  settles after 48 hours if the cleanup has not run yet. Once the hold is gone,
  settlement quarantines the call. Never charge a call with an unknown hold
  another way.
- Retries reuse the same keys: the idempotency key for a hold, the Gateway log
  ID for a charge, and the flush ID for a pool posting. A failed flush retries
  its original claim. A new ID there would charge twice.
- A wallet flush posts no credits for Code Mode runs. The tool-runs meter
  charges those past the monthly allowance.

## Calls the organization pays for

A call on the organization's own key or gateway takes no hold and no credits. A
member's estimated cost still counts toward their monthly cap before the call
is sent, and a capped member cannot use a model Tedix cannot price.

## Settlement mode

`TEDIX_BILLING_SETTLEMENT_MODE` must be `managed`, `external` or `disabled`; a
missing or unknown value throws. Only `managed` holds and charges credits. The
other modes still enforce entitlements.
