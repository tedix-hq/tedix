import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { externalAgentSessions as d1ExternalAgentSessions } from "../../schema/external-agent-identity";
import { ExternalAgentIdentityError } from "./errors";
import {
	diagnoseMutableSession,
	getExternalAgentSession,
} from "./session-state";

export type ExternalAgentKnowledgeCheckpoint = {
	idempotencyKey: string;
	workItemId: string;
	summary: string;
	evidenceRefs: string[];
	artifactRef: string | null;
	recordedAt: string;
};

export type ExternalAgentKnowledgeDisposition =
	| {
			type: "handoff";
			idempotencyKey: string;
			workItemId: string;
			handoffId: string;
			reviewWorkItemId: string;
			stewardTediId: string;
			recordedAt: string;
	  }
	| {
			type: "no_handoff";
			idempotencyKey: string;
			workItemId: string;
			reason: string;
			recordedAt: string;
	  }
	| {
			type: "zero_work";
			idempotencyKey: string;
			reason: string;
			recordedAt: string;
	  };

export function readExternalAgentKnowledgeLifecycle(
	metadata: Record<string, JsonValue>,
): {
	checkpoints: ExternalAgentKnowledgeCheckpoint[];
	disposition?: ExternalAgentKnowledgeDisposition;
} {
	const value = metadata.knowledgeLifecycle;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { checkpoints: [] };
	}
	const record = value as Record<string, unknown>;
	return {
		checkpoints: Array.isArray(record.checkpoints)
			? (record.checkpoints as ExternalAgentKnowledgeCheckpoint[])
			: [],
		...(record.disposition &&
		typeof record.disposition === "object" &&
		!Array.isArray(record.disposition)
			? {
					disposition: record.disposition as ExternalAgentKnowledgeDisposition,
				}
			: {}),
	};
}

export async function recordExternalAgentKnowledgeCheckpoint(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		checkpoint: ExternalAgentKnowledgeCheckpoint;
	},
): Promise<ExternalAgentKnowledgeCheckpoint> {
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const session = await getExternalAgentSession(db, params);
	if (session?.status !== "active") {
		return diagnoseMutableSession(db, params);
	}
	const lifecycle = readExternalAgentKnowledgeLifecycle(session.metadata);
	const existing = lifecycle.checkpoints.find(
		(item) => item.idempotencyKey === params.checkpoint.idempotencyKey,
	);
	if (existing) {
		const { recordedAt: _existingAt, ...existingContent } = existing;
		const { recordedAt: _requestedAt, ...requestedContent } = params.checkpoint;
		if (
			stableStringify(existingContent) !== stableStringify(requestedContent)
		) {
			throw new ExternalAgentIdentityError(
				"knowledge_disposition_conflict",
				"Knowledge checkpoint idempotency key was reused with different content",
			);
		}
		return existing;
	}
	const checkpoints = [...lifecycle.checkpoints, params.checkpoint].slice(-20);
	const updated = await db
		.update(externalAgentSessions)
		.set({
			lastSeenAt: params.checkpoint.recordedAt,
			metadata: {
				...session.metadata,
				knowledgeLifecycle: { ...lifecycle, checkpoints },
			},
		})
		.where(
			and(
				eq(externalAgentSessions.organizationId, params.organizationId),
				eq(externalAgentSessions.principalId, params.principalId),
				eq(externalAgentSessions.id, params.sessionId),
				eq(externalAgentSessions.status, "active"),
				eq(externalAgentSessions.metadata, session.metadata),
			),
		)
		.returning({ id: externalAgentSessions.id });
	if (!updated[0]) {
		return recordExternalAgentKnowledgeCheckpoint(db, params);
	}
	return params.checkpoint;
}

export async function recordExternalAgentKnowledgeDisposition(
	db: DbClient,
	params: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		disposition: ExternalAgentKnowledgeDisposition;
	},
): Promise<ExternalAgentKnowledgeDisposition> {
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const session = await getExternalAgentSession(db, params);
	if (session?.status !== "active") {
		return diagnoseMutableSession(db, params);
	}
	const lifecycle = readExternalAgentKnowledgeLifecycle(session.metadata);
	if (lifecycle.disposition) {
		const { recordedAt: _existingAt, ...existingContent } =
			lifecycle.disposition;
		const { recordedAt: _requestedAt, ...requestedContent } =
			params.disposition;
		if (
			stableStringify(existingContent) !== stableStringify(requestedContent)
		) {
			throw new ExternalAgentIdentityError(
				"knowledge_disposition_conflict",
				"External Agent-Session already has a different knowledge disposition",
			);
		}
		return lifecycle.disposition;
	}
	const updated = await db
		.update(externalAgentSessions)
		.set({
			lastSeenAt: params.disposition.recordedAt,
			metadata: {
				...session.metadata,
				knowledgeLifecycle: { ...lifecycle, disposition: params.disposition },
			},
		})
		.where(
			and(
				eq(externalAgentSessions.organizationId, params.organizationId),
				eq(externalAgentSessions.principalId, params.principalId),
				eq(externalAgentSessions.id, params.sessionId),
				eq(externalAgentSessions.status, "active"),
				eq(externalAgentSessions.metadata, session.metadata),
			),
		)
		.returning({ id: externalAgentSessions.id });
	if (!updated[0]) {
		return recordExternalAgentKnowledgeDisposition(db, params);
	}
	return params.disposition;
}
