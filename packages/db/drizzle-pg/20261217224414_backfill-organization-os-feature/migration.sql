-- Absent features.os has always meant "OS not provisioned" (every reader
-- checks features.os === true). Store that explicitly so readers and the
-- plan-change statement no longer handle a missing key.
UPDATE organizations
SET features = COALESCE(features, '{}'::jsonb) || '{"os": false}'::jsonb
WHERE features IS NULL OR NOT (features ? 'os');
