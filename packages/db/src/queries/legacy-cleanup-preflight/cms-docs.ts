import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

/** 43fc712a7d: themes built before this day still link the retired stylesheet route. */
const HOT_THEME_REMOVED = "2026-12-08";
/** b0229b8d46: docs builds since this day always record their entry path. */
const DOCS_ENTRY_PATH_WRITTEN = "2026-10-06";

/** Work 0c96c33e: stored CMS bundles and docs builds that may still hold an older shape. */
export function cmsDocsPreflightChecks(): PreflightCheck[] {
	return [
		{
			check: "tenant_bundles by age, provenance and starter",
			staleFigure: 75,
			statement: sql`SELECT count(*) FILTER (WHERE b.source_revision IS NULL)::int AS "withoutSourceRevision",
				count(*) FILTER (WHERE b.source_revision IS NULL AND b.is_active)::int AS "activeWithoutSourceRevision",
				count(DISTINCT b.slug) FILTER (WHERE b.source_revision IS NULL)::int AS "slugsWithoutSourceRevision",
				count(DISTINCT b.slug) FILTER (WHERE b.source_revision IS NULL AND site.id IS NULL)::int AS "ofThoseWithoutASite",
				count(*)::int AS bundles,
				count(*) FILTER (WHERE b.is_active)::int AS active,
				count(*) FILTER (WHERE b.is_active AND left(b.deployed_at, 10) < ${HOT_THEME_REMOVED})::int AS "activeBeforeHotThemeRemoval"
				FROM tenant_bundles AS b LEFT JOIN cms_sites AS site ON site.slug = b.slug`,
		},
		{
			check: "cms_sites on the marketing starter",
			staleFigure: 3,
			statement: sql`SELECT count(DISTINCT site.id)::int AS sites,
				count(DISTINCT site.id) FILTER (WHERE strpos(b.modules_json::text, 'BaseMarketing') > 0)::int AS "activeBundleNamesRetiredStarter",
				count(DISTINCT site.id) FILTER (WHERE left(b.deployed_at, 10) < ${HOT_THEME_REMOVED})::int AS "activeBundleBeforeHotThemeRemoval",
				count(DISTINCT site.id) FILTER (WHERE b.id IS NULL)::int AS "withoutActiveBundle"
				FROM cms_sites AS site LEFT JOIN tenant_bundles AS b ON b.slug = site.slug AND b.is_active
				WHERE site.template_slug = 'marketing'`,
		},
		{
			check: "docs_sites active builds",
			staleFigure: 4,
			statement: sql`SELECT count(*)::int AS "activeBuilds",
				count(*) FILTER (WHERE left(build.created_at, 10) < ${DOCS_ENTRY_PATH_WRITTEN})::int AS "beforeEntryPath",
				count(*) FILTER (WHERE build.id IS NULL)::int AS "withoutBuildRow"
				FROM docs_sites AS site LEFT JOIN docs_builds AS build ON build.id = site.active_build_id
				WHERE site.active_build_id IS NOT NULL`,
		},
	];
}
