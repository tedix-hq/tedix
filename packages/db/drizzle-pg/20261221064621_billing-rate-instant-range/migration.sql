ALTER TABLE "provider_model_rate_versions" DROP CONSTRAINT "chk_provider_model_rate_interval", ADD CONSTRAINT "chk_provider_model_rate_interval" CHECK (CASE WHEN effective_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ](([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]+)?)?|24:00(:00([.]0+)?)?)([Zz]|[+-](0[0-9]|1[0-4]):[0-5][0-9])?)?$'
				AND pg_input_is_valid(effective_from, 'timestamp with time zone'::text)
			THEN regexp_replace(effective_from, '[.][0-9]+', '')::timestamp < timestamp '10000-01-01'
				AND (effective_from !~ '-[0-9]{2}:[0-9]{2}$'
					OR regexp_replace(effective_from, '[.][0-9]+', '')::timestamptz < timestamptz '10000-01-01 00:00:00+00')
			ELSE false END);