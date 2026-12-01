-- The incident produced large objects made entirely of character-offset keys.
-- Leave any oversized object with application fields for operator review.
DO $$
BEGIN
	PERFORM set_config('lock_timeout', '2s', true);
	UPDATE public.api_keys AS key
	SET metadata = '{}'::jsonb
	WHERE CASE
		WHEN jsonb_typeof(key.metadata) = 'object'
			AND octet_length(key.metadata::text) > 16384
		THEN NOT EXISTS (
			SELECT 1
			FROM jsonb_object_keys(key.metadata) AS field(name)
			WHERE field.name !~ '^(0|[1-9][0-9]*)$'
		)
		ELSE false
	END;
END
$$;
--> statement-breakpoint
DO $$
DECLARE
	existing_expression text;
	expected_expression constant text :=
		$expr$((jsonb_typeof(metadata) = 'object'::text) AND (octet_length((metadata)::text) <= 16384) AND (jsonb_typeof(scopes) = 'array'::text) AND (jsonb_typeof(ip_allowlist) = 'array'::text))$expr$;
BEGIN
	PERFORM set_config('lock_timeout', '2s', true);
	SELECT pg_get_expr(conbin, conrelid) INTO existing_expression
	FROM pg_constraint
	WHERE conrelid = 'public.api_keys'::regclass
		AND conname = 'api_keys_jsonb_guard';

	IF NOT FOUND THEN
		ALTER TABLE public.api_keys ADD CONSTRAINT api_keys_jsonb_guard CHECK (
			jsonb_typeof(metadata) = 'object'
			AND octet_length(metadata::text) <= 16384
			AND jsonb_typeof(scopes) = 'array'
			AND jsonb_typeof(ip_allowlist) = 'array'
		) NOT VALID;
	ELSIF existing_expression IS DISTINCT FROM expected_expression THEN
		RAISE EXCEPTION 'api_keys_jsonb_guard exists with a different expression';
	END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
	PERFORM set_config('lock_timeout', '2s', true);
	ALTER TABLE public.api_keys VALIDATE CONSTRAINT api_keys_jsonb_guard;
END
$$;
