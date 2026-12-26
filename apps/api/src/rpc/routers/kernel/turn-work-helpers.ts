import {
	monthlyCreditCapPath,
	runtimeInferenceDenialMessage,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import type { BillingPolicyDenialCode } from "./billing-reservation";

/**
 * Operator-facing notice when the kernel turn was denied by the workspace's
 * runtime-entitlement/billing admission — a deterministic policy denial, not a
 * provider failure. Kept distinct from the model-unavailable message so a
 * suspended billing account never impersonates an infra outage. The turn
 * still settles `failed`.
 */
export function renderKernelBillingBlockedMessage(
	code: BillingPolicyDenialCode,
	detail: string,
): string {
	const cap = monthlyCreditCapPath(code);
	if (cap) return `${runtimeInferenceDenialMessage(code)} ${cap}`;
	return `I couldn't run this turn. ${[runtimeInferenceDenialMessage(code), detail].filter(Boolean).join(" ")} An organization owner can review Billing at /admin/billing. For runtime entitlement settings, review the Team page's Runtime entitlement card.`;
}

/**
 * Read side: extract this run's delegation-chain depth from its metadata
 * (stamped by `kernelDelegateRunner` as parent+1). Reads `runRowMetadata` first,
 * then `runtimeMetadata`; a non-numeric/absent value ⇒ 0 (a top-level Home turn).
 */
export function readDelegationDepth(...sources: Array<unknown>): number {
	for (const source of sources) {
		if (source && typeof source === "object") {
			const value = (source as { delegationDepth?: unknown }).delegationDepth;
			if (typeof value === "number" && Number.isFinite(value)) return value;
		}
	}
	return 0;
}
