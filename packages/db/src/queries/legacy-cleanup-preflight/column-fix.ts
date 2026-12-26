import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

/** Report 2 (Work f77380ae F1, 01bc41ce, 8e283d0e): the rows each approved data fix still has to rewrite. */
export function columnFixPreflightChecks(): PreflightCheck[] {
	return [
		{
			check: "cms_sites.custom_domain without a domain claim",
			staleFigure: 1,
			// Platform hostnames need no claim (isPlatformHostname in the API).
			statement: sql`SELECT count(*)::int AS rows FROM cms_sites AS s
				WHERE s.custom_domain IS NOT NULL
					AND lower(s.custom_domain) !~ '(^|\\.)tedix\\.(dev|tech)$'
					AND NOT EXISTS (SELECT 1 FROM cms_domain_claims AS c WHERE c.hostname = s.custom_domain)`,
		},
	];
}
