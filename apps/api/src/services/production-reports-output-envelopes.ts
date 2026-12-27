/**
 * Counts, and under an approved write grant fills, the access envelope of
 * Output revisions that name a producing run and stored none. The value is the
 * one a new write by that run would store; an unknown run stays null.
 */
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { workspaceIdOfFeedScope } from "@tedix/api-contract/schemas/workspace-feed";
import {
	fillWorkspaceOutputIndexEnvelope,
	listNullEnvelopeRunRevisions,
} from "@tedix/db/queries/workspace-feed/output-envelope-backfill";
import { resolveRunAccessEnvelope } from "../rpc/routers/os-output-access";
import { queryDb } from "../rpc/routers/workspace-request-context";
import { parseDerivedAccessEnvelope } from "./os-derived-resource-access";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import { getWorkspaceOutputRuntime } from "./workspace-output-storage-runtime";

const LIMIT = 100;

type Resolution =
	| "no_sources"
	| "with_sources"
	| "unknown_run"
	| "missing_revision";

export async function runOutputEnvelopes(
	input: ProductionReportRunInput,
	approved?: { noSources: number; withSources: number },
): Promise<ProductionReportRun> {
	const db = queryDb(input.context);
	const store = getWorkspaceOutputRuntime();
	const listed = await listNullEnvelopeRunRevisions(db, LIMIT + 1);
	const found = await Promise.all(
		listed.slice(0, LIMIT).map(async (row) => {
			const scope = {
				organizationId: row.organizationId,
				workspaceId: workspaceIdOfFeedScope(row.workspaceId) ?? "",
			};
			const revision = scope.workspaceId
				? await store.outputQuery(scope, {
						op: "revision",
						revisionId: row.revisionId,
					})
				: undefined;
			// A value the store already holds is copied to the index as it is.
			const accessEnvelope = revision
				? (revision.accessEnvelope ??
					(await resolveRunAccessEnvelope(input.context, {
						organizationId: row.organizationId,
						skillRunId: row.skillRunId!,
					})))
				: null;
			const parsed = parseDerivedAccessEnvelope(accessEnvelope);
			const resolution: Resolution = !revision
				? "missing_revision"
				: !parsed
					? "unknown_run"
					: parsed.sources.length
						? "with_sources"
						: "no_sources";
			return {
				...row,
				scope,
				storeIsNull: revision?.accessEnvelope === null,
				accessEnvelope: parsed ? accessEnvelope : null,
				resolution,
			};
		}),
	);
	const counts = new Map<string, ProductionReportRow & { rows: number }>();
	for (const item of found) {
		const key = [
			item.organizationId,
			item.scope.workspaceId,
			item.resolution,
			item.storeIsNull,
		].join(":");
		const count = counts.get(key);
		if (count) count.rows++;
		else
			counts.set(key, {
				organizationId: item.organizationId,
				workspaceId: item.scope.workspaceId,
				resolution: item.resolution,
				storeIsNull: item.storeIsNull,
				rows: 1,
			});
	}
	const rows: ProductionReportRow[] = [...counts.values()];
	const complete = listed.length <= LIMIT;
	if (!approved) return { rows, complete, nextCursor: null, store: "postgres" };

	const writable = found.filter((item) => item.accessEnvelope !== null);
	const total = (resolution: Resolution) =>
		writable.filter((item) => item.resolution === resolution).length;
	if (
		total("no_sources") > approved.noSources ||
		total("with_sources") > approved.withSources
	)
		throw new Error("More revisions would be filled than the grant approves");
	for (const item of writable) {
		const accessEnvelope = item.accessEnvelope!;
		if (item.storeIsNull)
			await store.outputQuery(item.scope, {
				op: "fillEnvelope",
				revisionId: item.revisionId,
				accessEnvelope,
			});
		await fillWorkspaceOutputIndexEnvelope(db, {
			organizationId: item.organizationId,
			revisionId: item.revisionId,
			accessEnvelope,
		});
	}
	const left = await listNullEnvelopeRunRevisions(db, LIMIT + 1);
	rows.push({ resolution: "left_after_write", rows: left.length });
	return { rows, complete, nextCursor: null, store: "postgres" };
}
