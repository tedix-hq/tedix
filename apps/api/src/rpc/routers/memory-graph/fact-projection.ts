import { organizationMemoryWriter } from "../../../services/organization-memory-binding";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { MemoryFact, NewMemoryFact } from "@tedix/db/schema/memory-facts";
import {
	agentMemoryProjectionProfileNames,
	deleteCanonicalMemoryProjection,
	reconcileCanonicalMemoryProjection,
} from "../../../integrations/cloudflare/agent-memory";
import { type BaseContext } from "../../orpc";

export function createGapFact(
	context: BaseContext,
	params: Pick<
		NewMemoryFact,
		"organizationId" | "domainId" | "content" | "metadata"
	> & { tediId?: string },
): Promise<MemoryFact> {
	return organizationMemoryWriter(context, "memory_graph_gaps_detect").create({
		...params,
		id: crypto.randomUUID(),
		tediId: params.tediId ?? null,
		factType: "gap",
		confidence: 0.8,
		visibility: params.tediId ? "private" : "org",
		accessCount: 0,
	});
}

export function reconcileFactProjection(
	context: BaseContext,
	fact: MemoryFact,
): Promise<void> {
	const work = reconcileCanonicalMemoryProjection(context.env.AGENT_MEMORY, {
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
	}).catch((error) => {
		console.error("[memory.lifecycle] Agent Memory reconcile failed", {
			factId: fact.id,
			exception: safeExceptionTopology(error),
		});
	});
	if (context.waitUntil) {
		context.waitUntil(work);
		return Promise.resolve();
	}
	return work;
}

export function deleteFactProjection(
	context: BaseContext,
	fact: MemoryFact,
): Promise<void> {
	const work = deleteCanonicalMemoryProjection(
		context.env.AGENT_MEMORY,
		agentMemoryProjectionProfileNames({
			orgId: fact.organizationId,
			tediId: fact.tediId,
			memoryScope: fact.memoryScope,
		}),
		fact.id,
		fact.organizationId,
	).catch((error) => {
		console.error("[memory.lifecycle] Agent Memory delete failed", {
			factId: fact.id,
			exception: safeExceptionTopology(error),
		});
	});
	if (context.waitUntil) {
		context.waitUntil(work);
		return Promise.resolve();
	}
	return work;
}
