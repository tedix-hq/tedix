-- Every logs database carries exactly one directory row. A database that
-- never had one (an installation's first or only logs database) becomes the
-- active partition covering every date, which is how readers treated an
-- empty directory before. Sealed and active rows are kept as they are.
INSERT INTO "log_partition" ("id", "state", "from_ts", "to_ts", "created_at")
SELECT lower(hex(randomblob(16))), 'active', '1970-01-01T00:00:00.000Z', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE NOT EXISTS (SELECT 1 FROM "log_partition");
