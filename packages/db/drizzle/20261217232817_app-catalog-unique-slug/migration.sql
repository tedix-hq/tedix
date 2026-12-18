-- Older catalog imports could leave two rows holding one slug. Keep the
-- oldest claim (created_at, then id, as readers resolved it), move the other
-- holders aside under the same `-retired-<id>` form writers use, then let the
-- database enforce one holder per slug as Postgres does with
-- app_catalog_slug_key.
UPDATE `app_catalog`
SET `slug` = `slug` || '-retired-' || substr(`id`, 1, 8)
WHERE `slug` IS NOT NULL
	AND EXISTS (
		SELECT 1 FROM `app_catalog` AS `older`
		WHERE `older`.`slug` = `app_catalog`.`slug`
			AND (
				coalesce(`older`.`created_at`, '') < coalesce(`app_catalog`.`created_at`, '')
				OR (
					coalesce(`older`.`created_at`, '') = coalesce(`app_catalog`.`created_at`, '')
					AND `older`.`id` < `app_catalog`.`id`
				)
			)
	);--> statement-breakpoint
CREATE UNIQUE INDEX `app_catalog_slug_unique` ON `app_catalog` (`slug`);
