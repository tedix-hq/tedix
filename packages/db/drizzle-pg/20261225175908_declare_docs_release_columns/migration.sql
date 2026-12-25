-- Adopt the columns installed by 20261125200119_docs_release_order without
-- touching release ordering, existing activation markers, or the trigger.
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = 'docs_releases'
			AND column_name = 'release_order' AND data_type = 'bigint'
			AND is_nullable = 'NO' AND identity_generation = 'ALWAYS'
	) THEN
		RAISE EXCEPTION 'Expected docs_releases.release_order to be a bigint GENERATED ALWAYS identity';
	END IF;

	IF NOT EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = 'docs_sites'
			AND column_name = 'active_release_id' AND data_type = 'text'
			AND is_nullable = 'YES' AND column_default IS NULL
			AND is_generated = 'NEVER'
	) THEN
		RAISE EXCEPTION 'Expected docs_sites.active_release_id to be nullable text without a default';
	END IF;
END;
$$;
