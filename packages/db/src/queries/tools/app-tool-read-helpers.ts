import { and, sql } from "drizzle-orm";
import { appTools } from "../../schema-pg/tables/apps";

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

// Match every normalized term; strpos treats "%" as a literal character.
export function toolSearchCondition(query: string | undefined) {
	const terms = toolSearchTerms(query);
	if (terms.length === 0) return undefined;

	const searchable = sql`lower(replace(replace(${appTools.toolId} || ' ' || ${appTools.title} || ' ' || coalesce(${appTools.description}, ''), '_', ' '), '-', ' '))`;
	return and(...terms.map((term) => sql`strpos(${searchable}, ${term}) > 0`));
}

export function scopePreviewColumns() {
	return {
		title: appTools.title,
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
