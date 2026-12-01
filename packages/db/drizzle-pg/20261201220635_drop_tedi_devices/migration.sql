-- Work-Item: b024a59f-2a21-4887-9554-57206edb9a38
DO $$
BEGIN
	IF to_regclass('tedi_devices') IS NULL THEN
		RETURN;
	END IF;
	LOCK TABLE "tedi_devices" IN ACCESS EXCLUSIVE MODE;
	IF EXISTS (SELECT 1 FROM "tedi_devices") THEN
		RAISE EXCEPTION 'Cannot drop tedi_devices while it contains rows';
	END IF;
	DROP TABLE "tedi_devices";
END;
$$;
