/// <reference path="../../worker-configuration.d.ts" />

import type { DbClient } from "@tedix/db/client";
import {
	type GraphRecord,
	type GraphRecordKind,
	listCanonicalGraphRecords,
	listPendingGraphRecordIds,
	queueGraphRecordRepairs,
	readCanonicalGraphEdgesFrom,
	readCanonicalGraphRecords,
} from "@tedix/db/queries/graph-projection/record-differences";
import {
	findRecordsMissingInGraph,
	findRecordsPresentInGraph,
	graphRecordKey,
	listGraphRecords,
} from "../integrations/graph-record-reads";

/** Records per call that one comparison returns and one repair accepts. */
const MAX_DIFFERENCES = 200;
const PAGE_SIZE = 5_000;
/** Stop starting pages here; the gateway allows this route 60 seconds. */
const COMPARE_BUDGET_MS = 15_000;

/** The canonical ids are walked first, then the ids in the graph. */
export type GraphRecordCursor = {
	side: "canonical" | "graph";
	after: string | null;
};

type Scope = {
	db: DbClient;
	env: CloudflareEnv;
	organizationId: string;
	kind: GraphRecordKind;
};

/** The given graph records that have no canonical row. */
async function withoutCanonicalRow(
	scope: Scope,
	records: readonly GraphRecord[],
): Promise<GraphRecord[]> {
	const canonical =
		scope.kind === "edge"
			? await readCanonicalGraphEdgesFrom(scope.db, {
					organizationId: scope.organizationId,
					sourceFactIds: [
						...new Set(
							records.flatMap((record) => record.edge?.sourceFactId ?? []),
						),
					],
				})
			: await readCanonicalGraphRecords(scope.db, {
					...scope,
					ids: records.map((record) => record.id),
				});
	const keys = new Set(canonical.map(graphRecordKey));
	return records.filter((record) => !keys.has(graphRecordKey(record)));
}

/**
 * Keep only real differences. A record with a waiting event is set aside: the
 * drain will settle it. The others are read again on both sides after that
 * check, so a record that changed since the first read is not reported.
 */
async function confirmDifferences(
	scope: Scope,
	found: { missing: string[]; extra: GraphRecord[] },
) {
	const pending = await listPendingGraphRecordIds(scope.db, {
		...scope,
		ids: [...found.missing, ...found.extra.map((record) => record.id)],
	});
	const canonical = await readCanonicalGraphRecords(scope.db, {
		...scope,
		ids: found.missing.filter((id) => !pending.has(id)),
	});
	const [missing, inGraph] = await Promise.all([
		findRecordsMissingInGraph(scope.env, { ...scope, records: canonical }),
		findRecordsPresentInGraph(scope.env, {
			...scope,
			records: found.extra.filter((record) => !pending.has(record.id)),
		}),
	]);
	return {
		missing,
		extra: await withoutCanonicalRow(scope, inGraph),
		pending: [...pending],
	};
}

export async function compareGraphRecords(
	input: Scope & {
		cursor?: GraphRecordCursor;
		pageSize?: number;
	},
) {
	const { cursor, pageSize = PAGE_SIZE, ...scope } = input;
	const deadline = Date.now() + COMPARE_BUDGET_MS;
	const missing: string[] = [];
	const extra: GraphRecord[] = [];
	const scanned = { canonical: 0, graph: 0 };
	let next: GraphRecordCursor | null = cursor ?? {
		side: "canonical",
		after: null,
	};
	do {
		const page: GraphRecordCursor = next;
		const read = { ...scope, after: page.after, limit: pageSize };
		const canonicalSide = page.side === "canonical";
		const records = canonicalSide
			? await listCanonicalGraphRecords(scope.db, read)
			: await listGraphRecords(scope.env, read);
		const differences = canonicalSide
			? await findRecordsMissingInGraph(scope.env, { ...scope, records })
			: await withoutCanonicalRow(scope, records);

		const room = MAX_DIFFERENCES - missing.length - extra.length;
		const taken = differences.slice(0, room);
		if (canonicalSide) missing.push(...taken.map((record) => record.id));
		else extra.push(...taken);

		// A cut-off page resumes after the last difference it returned.
		const cutOff = differences.length > room;
		const last = cutOff ? taken.at(-1) : records.at(-1);
		scanned[page.side] +=
			cutOff && last ? records.indexOf(last) + 1 : records.length;
		if (cutOff || records.length === pageSize)
			next = {
				side: page.side,
				after: last
					? page.side === "graph"
						? graphRecordKey(last)
						: last.id
					: page.after,
			};
		else next = canonicalSide ? { side: "graph", after: null } : null;
	} while (
		next &&
		missing.length + extra.length < MAX_DIFFERENCES &&
		Date.now() < deadline
	);
	return {
		...(await confirmDifferences(scope, { missing, extra })),
		scanned,
		nextCursor: next,
	};
}

/** Queue ordinary events for the named records that still differ. */
export async function repairGraphRecords(
	input: Scope & { missing: string[]; extra: GraphRecord[] },
) {
	const { missing, extra, ...scope } = input;
	const confirmed = await confirmDifferences(scope, { missing, extra });
	const queued = await queueGraphRecordRepairs(scope.db, {
		...scope,
		upsertIds: confirmed.missing.map((record) => record.id),
		deletes: confirmed.extra,
	});
	const handled = new Set([
		...queued.upserts,
		...queued.deletes,
		...confirmed.pending,
	]);
	return {
		queued,
		pending: confirmed.pending,
		unchanged: [...missing, ...extra.map((record) => record.id)].filter(
			(id) => !handled.has(id),
		),
	};
}
