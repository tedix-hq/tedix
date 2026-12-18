import type { WorkflowStep } from "cloudflare:workers";
import type { DbClient } from "@tedix/db/client";
import { getFactById } from "@tedix/db/queries/memory-graph/facts";
import { reconcileCanonicalMemoryProjection } from "../integrations/cloudflare/agent-memory";

/** Each durable retry uses current canonical state, never the collected snapshot. */
export async function reconcileReflectedMemory(input: {
	step: WorkflowStep;
	db: DbClient;
	binding: CloudflareEnv["AGENT_MEMORY"];
	organizationId: string;
	factIds: readonly string[];
}): Promise<void> {
	for (const factId of input.factIds) {
		await input.step.do(
			`reconcile-agent-memory:${factId}`,
			{ retries: { limit: 3, delay: "5 seconds" }, timeout: "2 minutes" },
			async () => {
				const fact = await getFactById(
					input.db,
					{ organizationId: input.organizationId },
					factId,
				);
				if (!fact || fact.organizationId !== input.organizationId) {
					return { skipped: true };
				}
				await reconcileCanonicalMemoryProjection(input.binding, {
					factId: fact.id,
					orgId: fact.organizationId,
					tediId: fact.tediId,
					memoryScope: fact.memoryScope,
					usePolicy: fact.usePolicy,
					reviewStatus: fact.reviewStatus,
					archivedAt: fact.archivedAt,
					validTo: fact.validTo,
					content: fact.content,
					summary: fact.summary,
					factType: fact.factType,
					confidence: fact.confidence,
				});
				return { skipped: false };
			},
		);
	}
}
