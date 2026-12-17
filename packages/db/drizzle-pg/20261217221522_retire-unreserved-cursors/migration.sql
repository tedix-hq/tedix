-- tedix: destructive-reviewed Work-Item: 67661e4b-6a39-4075-9a01-af3b4520182c
-- Bookkeeping rows only, no billing data: two scan cursors of the daily
-- unreserved Gateway quarantine deleted in a5c8071c33. Their last values
-- (360000 and 220000, updated 2026-12-15T02:17:55Z) are kept in production
-- report receipt 352642f3 on the Work. Gateway call, charge and quarantine
-- rows are untouched.
DELETE FROM "billing_settlement_cursors" WHERE "name" IN ('legacy_unreserved_gateway_calls', 'legacy_unreserved_gateway_calls:backstop');
