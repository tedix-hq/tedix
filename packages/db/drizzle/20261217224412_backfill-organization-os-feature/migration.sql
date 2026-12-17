-- Absent features.os has always meant "OS not provisioned" (every reader
-- checks features.os === true). Store that explicitly so readers and the
-- plan-change statement no longer handle a missing key.
UPDATE `organizations`
SET `features` = json_set(COALESCE(`features`, '{}'), '$.os', json('false'))
WHERE `features` IS NULL OR json_type(`features`, '$.os') IS NULL;
