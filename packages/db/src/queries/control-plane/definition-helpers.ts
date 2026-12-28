import { and, eq, or, sql } from "drizzle-orm";
import type { policyPacks } from "../../schema-pg/tables/organizations";
import type {
	runtimeProfiles,
	workspaceTemplateSets,
} from "../../schema-pg/tables/tedis";
import { isRecord } from "@tedix/api-contract/utils/is-record";

export function normalizeSlug(value: string): string {
	return value.trim().toLowerCase();
}

export function deepMergeJson(
	base: Record<string, unknown>,
	overrides: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(overrides)) {
		const current = merged[key];
		if (isRecord(current) && isRecord(value)) {
			merged[key] = deepMergeJson(current, value);
		} else {
			merged[key] = value;
		}
	}
	return merged;
}

// System definitions are shared. Organization definitions with the same slug
// have separate heads even though revision numbers are globally unique.
export function visibleDefinitionHead(
	table:
		| typeof runtimeProfiles
		| typeof policyPacks
		| typeof workspaceTemplateSets,
	options?: { organizationId?: string; includeSystem?: boolean },
) {
	const owner = options?.organizationId;
	const visibility =
		options?.includeSystem === false
			? and(
					eq(table.scope, "organization"),
					owner ? eq(table.organizationId, owner) : undefined,
				)
			: owner
				? or(eq(table.organizationId, owner), eq(table.scope, "system"))
				: undefined;
	return and(
		visibility,
		sql`${table.version} = (
		select max(candidate.version)
		from ${table} candidate
		where candidate.scope = ${table.scope}
			and candidate.slug = ${table.slug}
			and (candidate.scope = 'system' or candidate.organization_id = ${table.organizationId})
	)`,
	);
}
