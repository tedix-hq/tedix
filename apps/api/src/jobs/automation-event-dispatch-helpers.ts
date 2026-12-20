import type { AutomationEvent } from "@tedix/api-contract/schemas/automation-events";
import { safeErrorClassification } from "../lib/safe-log-metadata";
import { createContext } from "../rpc/orpc";
import { buildInternalServiceBindingContext } from "../rpc/routers/kernel/internal-service-binding-context";

// The store sheds load, or restarts when its Worker is deployed; both clear
// within seconds, and appending the same record id twice stores it once.
const TRANSIENT_STORE_CLASSES = [
	"overloaded",
	"reset because its code was updated",
];

export function isTransientStoreFailure(error: unknown): boolean {
	const { messageClass, causeChain } = safeErrorClassification(error);
	return [messageClass, ...(causeChain ?? []).map((c) => c.messageClass)].some(
		(classes) =>
			classes?.some((phrase) => TRANSIENT_STORE_CLASSES.includes(phrase)),
	);
}

/** Canonical queue-event → skill-workflow admission mapping. */
export function buildAutomationSkillWorkflowInput(
	event: Extract<AutomationEvent, { kind: "skill_workflow" }>,
) {
	return {
		skillId: event.skillId,
		...(event.expectedSkillRevision === undefined
			? {}
			: { expectedSkillRevision: event.expectedSkillRevision }),
		slug: event.slug,
		tediId: event.tediId,
		// Top-level admission identity: runtime derives a deterministic opaque
		// run UUID from org + skill + tedi + this key. Keeping the same key in
		// params gives tenant code a separate downstream deliverable identity.
		idempotencyKey: event.idempotencyKey,
		params: {
			...event.params,
			automationIdempotencyKey: event.idempotencyKey,
		},
	};
}

export function internalContext(
	env: CloudflareEnv,
	organizationId: string,
	waitUntil?: (p: Promise<unknown>) => void,
) {
	const base = createContext(
		new Request("https://api/internal/queue/automation-events"),
		env,
		waitUntil,
	);
	return buildInternalServiceBindingContext(base, organizationId);
}
