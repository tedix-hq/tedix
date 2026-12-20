import type { Capability } from "@tedix/api-contract/contracts/capabilities";
import type { ConversationCapability } from "@tedix/api-contract/schemas/kernel-conversations";
import { attributionLabel } from "@/lib/capability-attribution";
import { formatDateTime } from "@/lib/time";

export const REPLAY_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

export function replayNameFor(capability: Capability): string {
	const normalized = capability.slug.replaceAll("-", "_");
	return /^[a-z]/.test(normalized) ? normalized : `cap_${normalized}`;
}

export function provenanceLabel(
	capability: ConversationCapability,
	tediNames: Record<string, string>,
): string {
	const attachedAt = new Date(capability.whyPresent.attachedAt);
	const when = Number.isNaN(attachedAt.getTime())
		? capability.whyPresent.attachedAt
		: formatDateTime(attachedAt);
	return `${attributionLabel(capability.whyPresent, tediNames)} on ${when}`;
}

export function availableCapabilities(
	catalog: readonly Capability[],
	attached: readonly ConversationCapability[],
): Capability[] {
	const attachedIds = new Set(
		attached.map((capability) => capability.capabilityId),
	);
	return catalog.filter((capability) => !attachedIds.has(capability.id));
}
