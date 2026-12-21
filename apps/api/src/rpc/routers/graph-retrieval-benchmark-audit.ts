import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import type { BaseContext } from "../orpc";
import type { BenchmarkActor } from "./graph-retrieval-benchmark-access";

export async function recordBenchmarkAudit(
	context: BaseContext,
	input: {
		organizationId: string;
		actor: BenchmarkActor;
		action: string;
		resourceType: string;
		resourceId: string;
		metadata?: Record<string, unknown>;
	},
): Promise<void> {
	const { GRAPH_RETRIEVAL_HARNESS_MODE } =
		await import("../../services/graph-retrieval-benchmark-harness");
	await insertAuditEvent(context.db, {
		organizationId: input.organizationId,
		actorType: input.actor.type,
		actorId: input.actor.id,
		action: input.action,
		resourceType: input.resourceType,
		resourceId: input.resourceId,
		metadata: {
			...input.metadata,
			externalAgentSessionId: context.externalAgentSessionId ?? null,
			harnessMode: GRAPH_RETRIEVAL_HARNESS_MODE,
		},
		ipAddress: context.headers.get("CF-Connecting-IP"),
		userAgent: context.headers.get("User-Agent"),
	});
}
