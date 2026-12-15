import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import type { RetrievalAdmission } from "../../services/retrieval-model-admission";

const MAX_CONTENT_BYTES = 32_000;
const FACT_SESSION_PREFIX = "fact:";

type AgentMemoryFailureOperation = "projection";
type AgentMemoryFailureStage = "get_profile" | "delete_session" | "remember";

function logAgentMemoryFailure(
	operation: AgentMemoryFailureOperation,
	stage: AgentMemoryFailureStage,
	error: unknown,
	totalMs?: number,
): void {
	console.error({
		component: "api.agent-memory",
		event: "agent_memory_failed",
		operation,
		stage,
		...(totalMs !== undefined && { totalMs }),
		exception: safeExceptionTopology(error),
	});
}

export interface CanonicalMemoryProjection {
	factId: string;
	content: string;
	summary?: string | null;
	factType: string;
	confidence: number;
}

export interface GovernedCanonicalMemoryProjection extends CanonicalMemoryProjection {
	orgId: string;
	tediId?: string | null;
	memoryScope?: string | null;
	usePolicy?: string | null;
	reviewStatus?: string | null;
	archivedAt?: string | null;
	validTo?: string | null;
}

const BLOCKED_REVIEW_STATUSES = new Set([
	"restricted",
	"rejected",
	"superseded",
	"stale",
	"disputed",
]);

export function isCanonicalMemoryReviewAllowed(
	reviewStatus?: string | null,
): boolean {
	return !BLOCKED_REVIEW_STATUSES.has(reviewStatus ?? "");
}

export function isCanonicalMemoryProjectable(
	fact: GovernedCanonicalMemoryProjection,
): boolean {
	return (
		!fact.archivedAt &&
		!fact.validTo &&
		fact.memoryScope !== "graph" &&
		fact.usePolicy !== "do_not_inject_automatically" &&
		isCanonicalMemoryReviewAllowed(fact.reviewStatus)
	);
}

export function agentMemoryOrgProfileName(orgId: string): string {
	return `org-${orgId}`.slice(0, 100);
}

function agentMemoryTediProfileName(orgId: string, tediId: string): string {
	return `org-${orgId}-tedi-${tediId}`.slice(0, 100);
}

export function agentMemoryProjectionProfileNames(params: {
	orgId: string;
	tediId?: string | null;
	memoryScope?: string | null;
}): string[] {
	if (params.memoryScope === "tedi" && params.tediId) {
		return [agentMemoryTediProfileName(params.orgId, params.tediId)];
	}
	return [agentMemoryOrgProfileName(params.orgId)];
}

function agentMemoryFactSessionId(factId: string): string {
	return `${FACT_SESSION_PREFIX}${factId}`.slice(0, 64);
}

function truncateUtf8(value: string, maxBytes: number): string {
	const bytes = new TextEncoder().encode(value);
	return bytes.byteLength <= maxBytes
		? value
		: new TextDecoder().decode(bytes.slice(0, maxBytes));
}

function projectionContent(fact: CanonicalMemoryProjection): string {
	return truncateUtf8(
		[
			"Tedix governed memory projection. D1 remains canonical.",
			`Canonical fact: ${fact.factId}`,
			`Type: ${fact.factType}`,
			`Confidence: ${fact.confidence}`,
			fact.summary ? `Summary: ${fact.summary}` : null,
			`Content: ${fact.content}`,
		]
			.filter((line): line is string => line !== null)
			.join("\n"),
		MAX_CONTENT_BYTES,
	);
}

export async function projectCanonicalMemory(
	namespace: AgentMemoryNamespace,
	profileName: string,
	fact: CanonicalMemoryProjection & { orgId: string },
): Promise<void> {
	const startedAt = Date.now();
	let stage: AgentMemoryFailureStage = "get_profile";
	let sent = false;
	let admitted: RetrievalAdmission | null | undefined;
	const content = projectionContent(fact);
	const admission =
		await import("../../services/managed-agent-memory-admission");
	try {
		admitted = await admission.admitManagedAgentMemoryInference(
			fact.orgId,
			content.length,
		);
		if (!admitted) {
			console.info("[agent-memory.projection] skipped", {
				profileName,
				reason: "inference_not_admitted",
			});
			return;
		}
		const { organizationStorageWrite } =
			await import("../../services/organization-storage-write");
		await organizationStorageWrite(fact.orgId, "agent-memory", async () => {
			const profile = await namespace.getProfile(profileName);
			const sessionId = agentMemoryFactSessionId(fact.factId);
			stage = "delete_session";
			await profile.deleteSession(sessionId);
			stage = "remember";
			sent = true;
			await profile.remember({ content, sessionId });
		});
		console.log("[agent-memory.projection] complete", {
			factId: fact.factId,
			organizationId: fact.orgId,
			profileName,
			provider: "workers-ai",
			payer: admitted.payer,
			executionId: admitted.executionId,
			billingReservationId: admitted.billingReservationId,
			totalMs: Date.now() - startedAt,
		});
	} catch (error) {
		logAgentMemoryFailure("projection", stage, error, Date.now() - startedAt);
		throw error;
	} finally {
		if (admitted) {
			await admission
				.settleManagedAgentMemoryInference(admitted, {
					sent,
					characters: content.length,
					callDurationMs: Date.now() - startedAt,
				})
				.catch((error: unknown) => {
					console.error("[agent-memory.projection] usage record failed", {
						organizationId: fact.orgId,
						executionId: admitted?.executionId,
						exception: safeExceptionTopology(error),
					});
				});
		}
	}
}

export async function deleteCanonicalMemoryProjection(
	namespace: AgentMemoryNamespace | undefined,
	profileNames: Iterable<string>,
	factId: string,
	orgId: string,
): Promise<void> {
	if (!namespace) return;
	const sessionId = agentMemoryFactSessionId(factId);
	const { organizationStorageWrite } =
		await import("../../services/organization-storage-write");
	await organizationStorageWrite(orgId, "agent-memory", () =>
		Promise.all(
			[...new Set(profileNames)].map(async (profileName) => {
				const profile = await namespace.getProfile(profileName);
				await profile.deleteSession(sessionId);
			}),
		),
	);
}

/** Reconcile the rebuildable semantic projection from one canonical D1 row. */
export async function reconcileCanonicalMemoryProjection(
	namespace: AgentMemoryNamespace | undefined,
	fact: GovernedCanonicalMemoryProjection,
): Promise<void> {
	if (!namespace) return;
	const profileNames = agentMemoryProjectionProfileNames(fact);
	if (!isCanonicalMemoryProjectable(fact)) {
		await deleteCanonicalMemoryProjection(
			namespace,
			profileNames,
			fact.factId,
			fact.orgId,
		);
		return;
	}
	await projectCanonicalMemory(namespace, profileNames[0]!, fact);
}
