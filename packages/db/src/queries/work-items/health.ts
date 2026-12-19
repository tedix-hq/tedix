import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, lt, or } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	workProjectHealthJudgments as d1WorkProjectHealthJudgments,
	type WorkProjectHealthJudgment,
} from "../../schema/work-cases";
import { type WorkHealthStatus } from "../../schema/work-case-status";
import {
	requireActivePrincipal,
	requireExternalSession,
	requireProject,
} from "./factory-validation";

export interface RecordWorkProjectHealthParams {
	id: string;
	orgId: string;
	projectId: string;
	status: WorkHealthStatus;
	summary: string;
	targetAt?: string | null;
	actorType: "user" | "tedi" | "external_agent" | "system";
	actorId: string;
	actorSessionId?: string;
	externalSessionKey?: string;
	metadata?: Record<string, JsonValue>;
	observedAt: string;
}
export async function recordWorkProjectHealthJudgment(
	db: DbQueryClient,
	p: RecordWorkProjectHealthParams,
): Promise<WorkProjectHealthJudgment> {
	await Promise.all([
		requireProject(db, p.orgId, p.projectId),
		requireActivePrincipal(db, {
			orgId: p.orgId,
			type: p.actorType,
			id: p.actorId,
		}),
	]);
	if (p.actorType === "external_agent") {
		if (!p.actorSessionId || !p.externalSessionKey)
			throw new Error(
				"External project-health actor requires an exact session fence",
			);
		await requireExternalSession(db, {
			orgId: p.orgId,
			principalId: p.actorId,
			sessionId: p.actorSessionId,
			externalSessionKey: p.externalSessionKey,
		});
	}
	return (
		await db
			.insert(coreTable(db, d1WorkProjectHealthJudgments))
			.values({
				id: p.id,
				orgId: p.orgId,
				projectId: p.projectId,
				status: p.status,
				summary: p.summary,
				targetAt: p.targetAt,
				actorType: p.actorType,
				actorId: p.actorId,
				actorSessionId: p.actorSessionId,
				actorExternalSessionKey: p.externalSessionKey,
				metadata: p.metadata ?? {},
				observedAt: p.observedAt,
			})
			.returning()
	)[0]!;
}
export async function listWorkProjectHealthJudgments(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId: string;
		limit?: number;
		before?: { observedAt: string; id: string };
	},
) {
	const judgments = coreTable(db, d1WorkProjectHealthJudgments);
	const { before } = p;
	return db
		.select()
		.from(judgments)
		.where(
			and(
				eq(judgments.orgId, p.orgId),
				eq(judgments.projectId, p.projectId),
				before
					? or(
							lt(judgments.observedAt, before.observedAt),
							and(
								eq(judgments.observedAt, before.observedAt),
								lt(judgments.id, before.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(judgments.observedAt), desc(judgments.id))
		.limit(Math.min(p.limit ?? 50, 200));
}
