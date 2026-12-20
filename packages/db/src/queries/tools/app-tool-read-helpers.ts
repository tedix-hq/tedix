import { and, sql } from "drizzle-orm";
import { containsText } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import type { appTools as schemaAppTools } from "../../schema/tools";

function toolSearchTerms(query: string | undefined): string[] {
	return [
		...new Set(
			(query ?? "")
				.slice(0, 200)
				.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
				.toLowerCase()
				.replace(/[_\-\s]+/g, " ")
				.trim()
				.split(" ")
				.filter(Boolean),
		),
	];
}

// Match every normalized term; containsText treats "%" as a literal character.
export function toolSearchCondition(
	db: DbQueryClient,
	appTools: typeof schemaAppTools,
	query: string | undefined,
) {
	const terms = toolSearchTerms(query);
	if (terms.length === 0) return undefined;

	const searchable = sql`lower(replace(replace(${appTools.toolId} || ' ' || ${appTools.title} || ' ' || coalesce(${appTools.description}, ''), '_', ' '), '-', ' '))`;
	return and(...terms.map((term) => containsText(db, searchable, term)));
}

export function scopePreviewColumns(appTools: typeof schemaAppTools) {
	return {
		id: appTools.id,
		appId: appTools.appId,
		toolId: appTools.toolId,
		toolTypeId: appTools.toolTypeId,
		annotations: appTools.annotations,
		writeCapability: appTools.writeCapability,
		authRequired: appTools.authRequired,
		visibility: appTools.visibility,
		config: appTools.config,
		enabled: appTools.enabled,
	};
}
