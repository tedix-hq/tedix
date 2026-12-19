import { and, eq, notExists, sql, type SQLWrapper } from "drizzle-orm";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workEvents } from "../../schema/work-events";
import { WorkControlError } from "./factory-validation";

export const OBSERVATION_EVENT = "work.observation_recorded";
export const OBSERVATION_SCHEMA = "tedix.work-observation.v1";

type EventColumns = {
	[
		K in
			| "payload"
			| "eventType"
			| "orgId"
			| "workItemId"
			| "sequence"
			| "actorType"
			| "actorId"
	]: SQLWrapper;
};

/** Comments and arbitrary comment metadata never enter this credential-derived ledger. */
export function observationEvent(
	db: DbQueryClient,
	event: EventColumns,
	kind: "verification" | "confirmation",
) {
	return sql`${event.eventType}=${OBSERVATION_EVENT}
		AND ${jsonRead(db, event.payload, ["schema"])}=${OBSERVATION_SCHEMA}
		AND ${jsonRead(db, event.payload, ["kind"])}=${kind}
		AND ${jsonRead(db, event.payload, ["record", "orgId"])}=${event.orgId}
		AND ${jsonRead(db, event.payload, ["record", "workItemId"])}=${event.workItemId}
		AND ((${event.actorType}='system' AND ${event.actorId}='work-observation-migration')
		 OR (${kind}='confirmation'
		 AND ((${event.actorType}=${jsonRead(db, event.payload, ["record", "principalType"])}
		 AND ${event.actorId}=${jsonRead(db, event.payload, ["record", "principalId"])} )
		 OR (${event.actorType}='system' AND ${jsonRead(db, event.payload, ["record", "principalType"])}='organization'
		 AND ${event.actorId}='organization:' || (${jsonRead(db, event.payload, ["record", "principalId"])})))))`;
}

/** Append-only corrections keep history; only the latest principal stance is current. */
export function currentConfirmationEvent(
	db: DbQueryClient,
	event: EventColumns,
) {
	const table = coreTable(db, workEvents);
	const newer =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)(table, "newer_confirmation")
			: sqliteAlias(table, "newer_confirmation");
	return and(
		observationEvent(db, event, "confirmation"),
		notExists(
			db
				.select({ one: sql`1` })
				.from(newer)
				.where(
					and(
						observationEvent(db, newer, "confirmation"),
						sql`${newer.orgId}=${event.orgId} AND ${newer.workItemId}=${event.workItemId} AND ${newer.sequence}>${event.sequence}`,
						sql`${jsonRead(db, newer.payload, ["record", "principalType"])}=${jsonRead(db, event.payload, ["record", "principalType"])}`,
						sql`${jsonRead(db, newer.payload, ["record", "principalId"])}=${jsonRead(db, event.payload, ["record", "principalId"])}`,
					),
				),
		),
	);
}

/** Persisted confirmation payload in Work events, independent of retired tables. */
export type WorkConfirmation = {
	id: string;
	orgId: string;
	workItemId: string;
	principalType: "user" | "organization" | "tedi" | "external_agent";
	principalId: string;
	sessionId: string | null;
	evidenceRef: string;
	stance: "corroborates" | "contradicts";
	body: string;
	occurredAt: string;
	createdAt: string;
};

export interface AddWorkConfirmationParams {
	id: string;
	workItemId: string;
	orgId: string;
	principalType: WorkConfirmation["principalType"];
	principalId: string;
	sessionId?: string;
	evidenceRef: string;
	/** Defaults to `corroborates`, which is what every pre-stance row meant. */
	stance?: WorkConfirmation["stance"];
	body: string;
	occurredAt: string;
	createdAt?: string;
}

export async function recordWorkConfirmation(
	db: DbQueryClient,
	params: AddWorkConfirmationParams,
): Promise<{ confirmation: WorkConfirmation; inserted: boolean }> {
	const events = coreTable(db, workEvents);
	const [previous] = await db
		.select()
		.from(events)
		.where(
			and(
				eq(events.orgId, params.orgId),
				eq(events.workItemId, params.workItemId),
				currentConfirmationEvent(db, events),
				sql`${jsonRead(db, events.payload, ["record", "principalType"])}=${params.principalType}`,
				sql`${jsonRead(db, events.payload, ["record", "principalId"])}=${params.principalId}`,
			),
		)
		.limit(1);
	const old = previous?.payload.record as WorkConfirmation | undefined;
	const stance = params.stance ?? "corroborates";
	const sessionId = params.sessionId ?? null;
	if (
		old &&
		old.stance === stance &&
		old.sessionId === sessionId &&
		old.evidenceRef === params.evidenceRef &&
		old.body === params.body
	)
		return { confirmation: old, inserted: false };
	const confirmation: WorkConfirmation = {
		...params,
		id: old?.id ?? params.id,
		stance,
		sessionId,
		createdAt: old?.createdAt ?? params.createdAt ?? params.occurredAt,
	};
	// Two writers based on the same revision share one insert fence. A stale
	// caller must read again; it cannot silently overwrite a newer correction.
	const key = encodeURIComponent(
		JSON.stringify([
			params.orgId,
			params.workItemId,
			params.principalType,
			params.principalId,
		]),
	);
	const written = await db
		.insert(events)
		.values({
			id: `work-confirmation:${key}:${previous?.sequence ?? 0}`,
			orgId: params.orgId,
			workItemId: params.workItemId,
			eventType: OBSERVATION_EVENT,
			actorType:
				params.principalType === "organization"
					? "system"
					: params.principalType,
			actorId:
				params.principalType === "organization"
					? `organization:${params.principalId}`
					: params.principalId,
			actorSessionId: sessionId,
			payload: {
				schema: OBSERVATION_SCHEMA,
				kind: "confirmation",
				record: confirmation,
				deliveryRevision: previous ? String(previous.sequence) : null,
				summary: params.body,
			},
			occurredAt: params.occurredAt,
		})
		.onConflictDoNothing({ target: events.id })
		.returning({ id: events.id });
	if (!written.length)
		throw new WorkControlError(
			"CONFLICT",
			"Work confirmation changed; read the current observation before correcting it",
		);
	return { confirmation, inserted: !old };
}
