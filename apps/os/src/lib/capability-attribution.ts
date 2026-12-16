import type { ConversationCapability } from "@tedix/api-contract/schemas/kernel-conversations";

type WhyPresent = ConversationCapability["whyPresent"];

const ACTOR_PHRASES: Record<WhyPresent["type"], string> = {
	user: "a person",
	tedi: "a tedi",
	service: "a service",
	external_agent: "an external agent",
	api_key: "an API key",
	m2m: "an automated integration",
	anonymous: "an anonymous visitor",
	kernel: "Tedix",
};

/** Plain-words caption for who attached context; the raw id stays out of it. */
export function attributionLabel(
	whyPresent: Pick<WhyPresent, "type" | "actorId">,
	tediNames: Record<string, string>,
): string {
	const tediName =
		whyPresent.type === "tedi" ? tediNames[whyPresent.actorId] : undefined;
	return `Attached by ${tediName ?? ACTOR_PHRASES[whyPresent.type]}`;
}
