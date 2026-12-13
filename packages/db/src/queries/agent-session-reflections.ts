import { and, eq, inArray } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { jsonWrite } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	type AgentSessionEventRow,
	agentSessionEvents as d1AgentSessionEvents,
} from "../schema/agent-session-requests";
import { type WorkAgentSessionHarness } from "../schema/work-agent-sessions";
import { unchanged } from "./agent-session-request-helpers";
import {
	type AgentSessionRequestOwner,
	hydrateAgentSessionEventBody,
} from "./agent-session-requests";

interface AgentSessionLessonReflectionParams extends AgentSessionRequestOwner {
	harness: WorkAgentSessionHarness;
	sessionKey: string;
	id: string;
	inputKey: string;
}

type AgentSessionInferencePhase = "status" | "intake";

/** Receipt writes are serialized by the processor; CAS also protects replay/retention races. */
async function storeAgentSessionReflection(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams,
	patch: Partial<NonNullable<AgentSessionEventRow["lessonReflection"]>>,
): Promise<void> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const scope = and(
		eq(agentSessionEvents.id, params.id),
		eq(agentSessionEvents.organizationId, params.organizationId),
		eq(agentSessionEvents.userId, params.userId),
		eq(agentSessionEvents.harness, params.harness),
		eq(agentSessionEvents.sessionKey, params.sessionKey),
		eq(agentSessionEvents.kind, "turn"),
	);
	const [row] = await db
		.select()
		.from(agentSessionEvents)
		.where(scope)
		.limit(1);
	if (!row) return;
	const body = await hydrateAgentSessionEventBody(row, params);
	const key = await params.eventBodies!.write(params, {
		body: body.body,
		activity: body.activity,
		lessonReflection: {
			inputKey: "",
			response: "",
			...body.lessonReflection,
			...patch,
		},
	});
	const saved = await db
		.update(agentSessionEvents)
		.set({
			bodyR2Key: key,
			body: "",
			activity: null,
			lessonReflection: null,
			hasActivity: row.hasActivity || Boolean(body.activity),
			bodyArchivedAt: null,
		})
		.where(
			and(
				scope,
				unchanged(db, agentSessionEvents.bodyR2Key, row.bodyR2Key),
				unchanged(
					db,
					agentSessionEvents.lessonReflection,
					row.lessonReflection,
				),
			),
		)
		.returning({ id: agentSessionEvents.id });
	if (!saved.length)
		throw new Error("Session reflection changed during body write");
}

export async function hasAgentSessionLessonCoverage(
	db: DbQueryClient,
	params: Omit<AgentSessionLessonReflectionParams, "id"> & { ids: string[] },
): Promise<boolean> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	if (!params.ids.length) return false;
	const rows = await db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				// bound-params: the reflection window contributes at most three IDs.
				inArray(agentSessionEvents.id, params.ids.slice(0, 3)),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		)
		.limit(3);
	return (
		await Promise.all(
			rows.map((row) => hydrateAgentSessionEventBody(row, params)),
		)
	).some((row) => row.lessonReflection?.coverageInputKey === params.inputKey);
}

export async function recordAgentSessionLessonCoverage(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams,
): Promise<void> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	if (params.eventBodies)
		return storeAgentSessionReflection(db, params, {
			coverageInputKey: params.inputKey,
		});
	await db
		.update(agentSessionEvents)
		.set({
			lessonReflection: jsonWrite(
				db,
				agentSessionEvents.lessonReflection,
				["coverageInputKey"],
				params.inputKey,
			),
		})
		.where(
			and(
				eq(agentSessionEvents.id, params.id),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		);
}

export async function getAgentSessionLessonReflection(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams,
): Promise<string | null> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const [stored] = await db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.id, params.id),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		)
		.limit(1);
	const row = stored
		? await hydrateAgentSessionEventBody(stored, params)
		: undefined;
	return row?.lessonReflection?.inputKey === params.inputKey
		? row.lessonReflection.response
		: null;
}

export async function recordAgentSessionLessonReflection(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams & { response: string },
): Promise<void> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	if (params.eventBodies)
		return storeAgentSessionReflection(db, params, {
			inputKey: params.inputKey,
			response: params.response,
		});
	await db
		.update(agentSessionEvents)
		.set({
			lessonReflection: jsonWrite(
				db,
				jsonWrite(
					db,
					agentSessionEvents.lessonReflection,
					["inputKey"],
					params.inputKey,
				),
				["response"],
				params.response,
			),
		})
		.where(
			and(
				eq(agentSessionEvents.id, params.id),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		);
}

export async function getAgentSessionInferenceReflection(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams & {
		phase: AgentSessionInferencePhase;
	},
): Promise<string | null> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const [stored] = await db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.id, params.id),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		)
		.limit(1);
	const row = stored
		? await hydrateAgentSessionEventBody(stored, params)
		: undefined;
	const reflection = row?.lessonReflection?.[params.phase];
	return reflection?.inputKey === params.inputKey ? reflection.response : null;
}

export async function recordAgentSessionInferenceReflection(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams & {
		phase: AgentSessionInferencePhase;
		response: string;
	},
): Promise<void> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	if (params.eventBodies)
		return storeAgentSessionReflection(db, params, {
			[params.phase]: { inputKey: params.inputKey, response: params.response },
		});
	const receipt = {
		inputKey: params.inputKey,
		response: params.response,
	};
	await db
		.update(agentSessionEvents)
		.set({
			lessonReflection: jsonWrite(
				db,
				agentSessionEvents.lessonReflection,
				[params.phase],
				receipt,
			),
		})
		.where(
			and(
				eq(agentSessionEvents.id, params.id),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		);
}
