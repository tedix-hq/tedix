/** Plain words that help a person who does not know model names pick one. */
import type { ModelCatalogModel } from "../schemas/model-catalog-projection";

type GuidedModel = Partial<
	Pick<ModelCatalogModel, "provider" | "tier" | "governance" | "imageInput">
>;

const TIER_USE: Record<ModelCatalogModel["tier"], string> = {
	economy: "Fast, for quick answers and simple tasks",
	balanced: "For everyday work",
	frontier: "Thorough, for hard tasks; takes longer",
};

/**
 * What a model is good for, and whether it reads pictures. The catalog knows
 * neither for an organization's own gateway, so nothing is claimed there.
 */
export function modelUse(model: GuidedModel): string | null {
	const use =
		model.provider === "gateway" ||
		model.provider === "local-openai" ||
		!model.tier
			? null
			: model.governance?.routingMode === "adaptive"
				? "Picks a model for each message"
				: TIER_USE[model.tier];
	const pictures =
		model.imageInput === "supported"
			? "Reads pictures"
			: model.imageInput === "unsupported"
				? "Can’t read pictures"
				: null;
	return [use, pictures].filter(Boolean).join(" · ") || null;
}

type CreditPrice = NonNullable<ModelCatalogModel["creditPrice"]>;

/** How a price compares, weighted towards what a model reads: chats read more than they write. */
export function creditCostWord(
	price: CreditPrice,
): "Low cost" | "Medium cost" | "High cost" {
	const blended = (3 * price.inputPerMillion + price.outputPerMillion) / 4;
	return blended <= 100
		? "Low cost"
		: blended <= 1_000
			? "Medium cost"
			: "High cost";
}

/** Why a model cannot be chosen now, and who can change it. Null when it can. */
export function modelUnavailableReason(
	model: Pick<ModelCatalogModel, "deniedBy">,
): string | null {
	if (!model.deniedBy) return null;
	switch (model.deniedBy.filter) {
		case "provider_spend_limit":
			return model.deniedBy.detail;
		case "org_entitlement":
			return "Your organization’s plan does not allow AI replies right now. An owner can change that in Billing.";
		case "org_model_tier":
			return "Your organization’s rules do not allow this kind of model. An owner can change that.";
		case "tedi_model_tier":
			return "This tedi’s rules do not allow this kind of model.";
		case "provider_wired":
		case "runtime_compatibility":
			return "Its provider is not set up for your organization. An owner can add it in Settings > Providers.";
		default:
			return "You do not have access to this model.";
	}
}
