import { coreTable } from "../../core-store/client";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	type ExternalAgentSession,
	externalAgentSessions as d1ExternalAgentSessions,
} from "../../schema/external-agent-identity";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { ExternalAgentIdentityError } from "./errors";
import { readExternalAgentKnowledgeLifecycle } from "./knowledge-checkpoints";
import { hasExternalAgentSessionWorkAttempt } from "./session-reads";
import {
	diagnoseMutableSession,
	getExternalAgentSession,
} from "./session-state";

export async function endExternalAgentSession(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		endedAt: string;
		zeroWorkDisposition?: {
			idempotencyKey: string;
			reason: string;
		};
	},
): Promise<ExternalAgentSession> {
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const session = await getExternalAgentSession(db, params);
	const lifecycle = session
		? readExternalAgentKnowledgeLifecycle(session.metadata)
		: null;
	if (params.zeroWorkDisposition) {
		const requested = {
			type: "zero_work" as const,
			idempotencyKey: params.zeroWorkDisposition.idempotencyKey,
			reason: params.zeroWorkDisposition.reason,
			recordedAt: params.endedAt,
		};
		if (session?.status === "ended") {
			const existing = lifecycle?.disposition;
			if (
				existing?.type === "zero_work" &&
				existing.idempotencyKey === requested.idempotencyKey &&
				existing.reason === requested.reason
			) {
				return session;
			}
			throw new ExternalAgentIdentityError(
				"knowledge_disposition_conflict",
				"Ended external Agent-Session has a different knowledge disposition",
			);
		}
		if (
			session?.status === "active" &&
			(lifecycle?.disposition || lifecycle?.checkpoints.length)
		) {
			throw new ExternalAgentIdentityError(
				"knowledge_disposition_conflict",
				"Zero-work close requires a session with no checkpoint or final disposition",
			);
		}
		if (!session) {
			return diagnoseMutableSession(db, params, {
				requireActivePrincipal: false,
			});
		}
		const rows = await db
			.update(externalAgentSessions)
			.set({
				status: "ended",
				lastSeenAt: params.endedAt,
				endedAt: params.endedAt,
				metadata: {
					...session.metadata,
					knowledgeLifecycle: { ...lifecycle, disposition: requested },
				},
			})
			.where(
				and(
					eq(externalAgentSessions.organizationId, params.organizationId),
					eq(externalAgentSessions.principalId, params.principalId),
					eq(externalAgentSessions.id, params.sessionId),
					eq(externalAgentSessions.status, "active"),
					eq(externalAgentSessions.metadata, session.metadata),
					sql`NOT EXISTS (
						SELECT 1 FROM ${workAttempts} AS session_attempt
						WHERE session_attempt.org_id = ${params.organizationId}
							AND session_attempt.executor_type = 'external_agent'
							AND session_attempt.executor_id = ${params.principalId}
							AND session_attempt.executor_session_id = ${params.sessionId}
					)`,
				),
			)
			.returning();
		if (rows[0]) return rows[0];
		if (
			await hasExternalAgentSessionWorkAttempt(db, {
				organizationId: params.organizationId,
				principalId: params.principalId,
				sessionId: params.sessionId,
			})
		) {
			throw new ExternalAgentIdentityError(
				"knowledge_disposition_conflict",
				"Zero-work close is invalid after the session has owned a Work Item attempt",
			);
		}
		return endExternalAgentSession(db, params);
	}
	if (session?.status === "active" && !lifecycle?.disposition) {
		throw new ExternalAgentIdentityError(
			"knowledge_disposition_required",
			"External Agent-Session cannot end until it records a handoff, explicit no-handoff, or atomic zero-work disposition",
		);
	}
	const activeAttempts = await db
		.select({ id: workAttempts.id })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.organizationId),
				eq(workAttempts.executorType, "external_agent"),
				eq(workAttempts.executorId, params.principalId),
				eq(workAttempts.executorSessionId, params.sessionId),
				inArray(workAttempts.runtimeState, [
					"queued",
					"running",
					"waiting",
					"retrying",
				]),
			),
		)
		.limit(1);
	if (activeAttempts[0]) {
		throw new ExternalAgentIdentityError(
			"active_work_item_attempt",
			"External Agent-Session cannot end while it owns an active Work Item attempt",
		);
	}
	const rows = await db
		.update(externalAgentSessions)
		.set({
			status: "ended",
			lastSeenAt: params.endedAt,
			endedAt: params.endedAt,
		})
		.where(
			and(
				eq(externalAgentSessions.organizationId, params.organizationId),
				eq(externalAgentSessions.principalId, params.principalId),
				eq(externalAgentSessions.id, params.sessionId),
				eq(externalAgentSessions.status, "active"),
			),
		)
		.returning();
	if (!rows[0]) {
		return diagnoseMutableSession(db, params, {
			requireActivePrincipal: false,
		});
	}
	return rows[0];
}

export async function listStaleExternalAgentKnowledgeSessions(
	db: DbClient,
	params: {
		organizationId: string;
		staleBefore: string;
		limit: number;
	},
): Promise<ExternalAgentSession[]> {
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const rows = await db
		.select()
		.from(externalAgentSessions)
		.where(
			and(
				eq(externalAgentSessions.organizationId, params.organizationId),
				eq(externalAgentSessions.status, "active"),
				sql`${externalAgentSessions.lastSeenAt} < ${params.staleBefore}`,
			),
		)
		.orderBy(externalAgentSessions.lastSeenAt)
		.limit(params.limit);
	return rows.filter(
		(session) =>
			!readExternalAgentKnowledgeLifecycle(session.metadata).disposition,
	);
}
