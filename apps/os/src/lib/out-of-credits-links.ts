import { settingsPagePath } from "@/lib/os-settings-pages";

/** The Providers section that explains the three ways to use your own AI. */
export const OWN_AI_ANCHOR = "own-ai";
export const OWN_AI_LINK = {
	label: "Use your own AI",
	href: `${settingsPagePath("models")}#${OWN_AI_ANCHOR}`,
};

/** The ways on when an organization has too few credits, most direct first. */
export function outOfCreditsLinks({
	trial,
	canManage,
	forTask = false,
}: {
	trial: boolean | undefined;
	canManage: boolean;
	/** A tedi's task runs on Tedix credits or the organization's own key only. */
	forTask?: boolean;
}): Array<{ label: string; href: string }> {
	if (!canManage)
		return [
			...(forTask ? [] : [OWN_AI_LINK]),
			{ label: "See who can help", href: "/team?tab=members&role=owner" },
		];
	return [
		{ label: "Buy credits", href: "/admin/billing?tab=credit-packs" },
		// A trial cannot turn on pay-as-you-go; it chooses a plan first.
		...(trial === undefined
			? []
			: [
					trial
						? { label: "Compare plans", href: "/admin/billing?tab=plan" }
						: { label: "Pay-as-you-go", href: "/admin/billing?tab=limits" },
				]),
		forTask
			? {
					label: "Use your own API key",
					href: `${settingsPagePath("models")}?add=key`,
				}
			: OWN_AI_LINK,
	];
}
