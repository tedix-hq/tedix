import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { CommitmentWakeSource } from "../../schema/commitment-wake-outbox";
import { binary, type CommitmentChange } from "./commitment-changes";
import type { CommitmentWakeCursor } from "./commitment-wake-cursor";
import {
	isCommitmentSessionWake,
	type CommitmentWakeDueRow,
} from "./commitment-wakes";

export type CommitmentChangeSource = Pick<
	CommitmentWakeDueRow,
	"orgId" | "sourceKind" | "sourceId" | "changeKey"
> & { id?: string };

export function commitmentChangeProjection(tedi: {
	id: SQLWrapper;
	slug: SQLWrapper;
}) {
	return (
		key: SQL,
		orgId: SQLWrapper,
		kind: CommitmentChange["kind"],
		objectId: SQLWrapper,
		state: SQL,
		changedAt: SQL,
	) => ({
		key: sql<string>`${key}`.as("key"),
		orgId: sql<string>`${orgId}`.as("orgId"),
		tediId: sql<string>`${tedi.id}`.as("tediId"),
		slug: sql<string>`${tedi.slug}`.as("slug"),
		kind: sql<CommitmentChange["kind"]>`${kind}`.as("kind"),
		objectId: sql<string>`${objectId}`.as("objectId"),
		state: sql<string>`${state}`.as("state"),
		changedAt: sql<string>`${changedAt}`.as("changedAt"),
	});
}

export function commitmentChangeFilters(
	db: DbClient,
	source: CommitmentChangeSource | undefined,
	cursor: CommitmentWakeCursor | null | undefined,
) {
	// A session wake covers every change for one tedi in its window.
	const sessionTedi =
		source?.id && isCommitmentSessionWake({ id: source.id })
			? source.sourceId
			: null;
	const columns = {
		key: sql.identifier("key"),
		changedAt: sql.identifier("changedAt"),
		tediId: sql.identifier("tediId"),
	};
	const rawOrder = sql`${binary(db, columns.changedAt)}, ${binary(db, columns.key)}, ${binary(db, columns.tediId)}`;
	const rawPageFilter = sql`WHERE ${source?.changeKey ? sql`${columns.key} = ${source.changeKey}` : sql`TRUE`}
		AND ${sessionTedi ? sql`${columns.tediId} = ${sessionTedi}` : sql`TRUE`}
		AND ${cursor ? sql`(${rawOrder}) > (${cursor.changedAt}, ${cursor.key}, ${cursor.tediId})` : sql`TRUE`}`;

	return {
		rawOrder,
		rawPageFilter,
		matchesSource: (...kinds: CommitmentWakeSource[]) =>
			!source || Boolean(sessionTedi) || kinds.includes(source.sourceKind),
		rawSourceFilter: (kind: CommitmentWakeSource, orgColumn: string) =>
			!source
				? sql`TRUE`
				: sessionTedi
					? sql`${sql.identifier(orgColumn)} = ${source.orgId}`
					: source.sourceKind !== kind
						? sql`FALSE`
						: sql`${sql.identifier(orgColumn)} = ${source.orgId} AND id = ${source.sourceId}`,
		builderSourceFilter: (
			kind: CommitmentWakeSource,
			orgColumn: SQLWrapper,
			idColumn: SQLWrapper,
		) =>
			!source
				? undefined
				: sessionTedi
					? sql`${orgColumn} = ${source.orgId}`
					: source.sourceKind === kind
						? sql`${orgColumn} = ${source.orgId} AND ${idColumn} = ${source.sourceId}`
						: sql`FALSE`,
		builderPageFilter: (changes: {
			key: SQLWrapper;
			changedAt: SQLWrapper;
			tediId: SQLWrapper;
		}) =>
			and(
				source?.changeKey ? eq(changes.key, source.changeKey) : undefined,
				sessionTedi ? eq(changes.tediId, sessionTedi) : undefined,
				cursor
					? sql`(${changes.changedAt}, ${changes.key}, ${changes.tediId}) > (${cursor.changedAt}, ${cursor.key}, ${cursor.tediId})`
					: undefined,
			),
	};
}

export function compareCommitmentChanges(
	a: CommitmentChange,
	b: CommitmentChange,
) {
	for (const field of ["changedAt", "key", "tediId"] as const) {
		if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
	}
	return 0;
}
