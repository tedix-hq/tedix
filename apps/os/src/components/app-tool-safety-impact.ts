import type {
	ToolBlastRadius,
	ToolOperationalRiskTier,
	ToolWriteCapability,
} from "@tedix/api-contract/schemas/tool-policy-metadata";

export const WRITE_CAPABILITY_CHOICES: ReadonlyArray<{
	value: ToolWriteCapability;
	label: string;
	description: string;
}> = [
	{
		value: "read",
		label: "Only reads",
		description: "It looks things up and changes nothing.",
	},
	{
		value: "write",
		label: "Changes things",
		description:
			"It creates or updates something, such as posting a comment or editing a record.",
	},
	{
		value: "destructive",
		label: "Deletes or can't be undone",
		description:
			"It deletes data or makes a change that cannot be reversed. A person approves every call.",
	},
];

/**
 * How far one call reaches. Each value pairs a risk tier with a reach the
 * server accepts for it (`ToolPolicyMetadataSchema`).
 */
export const IMPACT_CHOICES: ReadonlyArray<{
	value: `${ToolOperationalRiskTier}:${ToolBlastRadius}`;
	label: string;
	description: string;
	/** Allowed for a destructive tool (a bounded write is refused). */
	destructive: boolean;
}> = [
	{
		value: "bounded_write:single_resource",
		label: "A small change to one item",
		description: "For example, adding a comment or updating one record.",
		destructive: false,
	},
	{
		value: "bounded_write:tenant",
		label: "Small changes across this organization",
		description:
			"For example, tagging several records. Each change is easy to check or undo.",
		destructive: false,
	},
	{
		value: "high_impact_write:tenant",
		label: "A big change in this organization",
		description:
			"Hard to undo, or it runs code, spends money or changes who can see something. A person approves every call.",
		destructive: true,
	},
	{
		value: "high_impact_write:multi_tenant",
		label: "A big change beyond this organization",
		description:
			"Hard to undo, and it can affect other organizations too. A person approves every call.",
		destructive: true,
	},
	{
		value: "external_side_effect:external_system",
		label: "An action outside Tedix",
		description:
			"It sends a message or file, posts in public, or moves money through another service. A person approves every call.",
		destructive: true,
	},
];

export type ImpactValue = (typeof IMPACT_CHOICES)[number]["value"];

export function impactFor(
	writeCapability: ToolWriteCapability | null,
	impact: ImpactValue | null,
): ImpactValue | null {
	if (writeCapability !== "destructive" || impact === null) return impact;
	return IMPACT_CHOICES.find((choice) => choice.value === impact)?.destructive
		? impact
		: null;
}
