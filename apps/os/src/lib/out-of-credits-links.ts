import { settingsPagePath } from "@/lib/os-settings-pages";

/** The ways on when an organization has too few credits, most direct first. */
export function outOfCreditsLinks({
	trial,
	canManage,
	hasOwnPlan = false,
	forTask = false,
}: {
	trial: boolean | undefined;
	canManage: boolean;
	/** The person can use their own computer for this chat, beside these links. */
	hasOwnPlan?: boolean;
	forTask?: boolean;
}): Array<{ label: string; href: string }> {
	if (!canManage)
		return [
			{ label: "See who can help", href: "/team?tab=members&role=owner" },
		];
	const providers = settingsPagePath("models");
	return [
		{ label: "Buy credits", href: "/admin/billing?tab=credit-packs" },
		// A trial cannot turn on pay-as-you-go; it chooses a plan first.
		...(trial === undefined
			? []
			: [
					trial
						? { label: "Choose a plan", href: "/admin/billing?tab=plan" }
						: { label: "Pay-as-you-go", href: "/admin/billing?tab=limits" },
				]),
		{ label: "Use your own API key", href: `${providers}?add=key` },
		// Changes how chat works for the whole organization.
		...(hasOwnPlan || forTask
			? []
			: [
					{
						label: "Use Claude Code on your computer",
						href: `${providers}#tedix-credits`,
					},
				]),
	];
}
