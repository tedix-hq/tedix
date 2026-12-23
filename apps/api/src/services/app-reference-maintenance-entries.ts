import type {
	AppReferenceChange,
	UnresolvedAggregateEntry,
} from "@tedix/api-contract/schemas/app-reference-maintenance";
import {
	AGGREGATE_APPS_PATH,
	type AppReferenceMetadataPath,
	type AppReferenceScanRow,
	type AppReferenceWrite,
	type AppSlugCandidate,
	INACTIVE_AGGREGATE_APPS_PATH,
} from "@tedix/db/queries/app-reference-maintenance";

type AggregateList = "aggregateApps" | "inactiveAggregateApps";
export type AggregateEntry = Record<string, unknown>;

export const AGGREGATE_LISTS: ReadonlyArray<{
	list: AggregateList;
	path: typeof AGGREGATE_APPS_PATH | typeof INACTIVE_AGGREGATE_APPS_PATH;
	column: "aggregateAppsJson" | "inactiveAggregateAppsJson";
}> = [
	{
		list: "aggregateApps",
		path: AGGREGATE_APPS_PATH,
		column: "aggregateAppsJson",
	},
	{
		list: "inactiveAggregateApps",
		path: INACTIVE_AGGREGATE_APPS_PATH,
		column: "inactiveAggregateAppsJson",
	},
];

export type AppReferencePlan = {
	changes: AppReferenceChange[];
	writes: AppReferenceWrite[];
};

export function parseArray(json: string | null): unknown[] | null {
	if (json === null) return null;
	try {
		const parsed: unknown = JSON.parse(json);
		return Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

export function isEntry(value: unknown): value is AggregateEntry {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringField(entry: AggregateEntry, key: string): string | null {
	const value = entry[key];
	return typeof value === "string" && value.length > 0 ? value : null;
}

export function appChange(
	row: Pick<AppReferenceScanRow, "id" | "organizationId">,
	field: string,
	before: string | null,
	after: string | null,
): AppReferenceChange {
	return {
		recordType: "app",
		recordId: row.id,
		appId: row.id,
		organizationId: row.organizationId,
		field,
		before,
		after,
	};
}

export function listWrite(
	row: AppReferenceScanRow,
	path: AppReferenceMetadataPath,
	before: string | null,
	next: unknown,
): AppReferenceWrite {
	return {
		kind: "app_metadata",
		appId: row.id,
		path,
		before,
		after: JSON.stringify(next),
		afterIsJson: true,
	};
}

export function unresolved(
	row: AppReferenceScanRow,
	list: AggregateList,
	index: number,
	slug: string | null,
	candidates: AppSlugCandidate[],
): UnresolvedAggregateEntry {
	return {
		appId: row.id,
		organizationId: row.organizationId,
		list,
		index,
		slug,
		reason:
			slug === null
				? "invalid_entry"
				: candidates.length === 0
					? "not_found"
					: "ambiguous",
		candidates: candidates.map((candidate) => ({
			appId: candidate.id,
			organizationId: candidate.organizationId,
		})),
	};
}
