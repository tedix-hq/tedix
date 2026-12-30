import {
	CheckCircle,
	Pulse,
	Shield,
	WarningCircle,
	XCircle,
} from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";

export const CATALOG_HEALTH = {
	healthy: {
		label: "Checked and working",
		description: "Its latest check passed.",
		variant: "success" as const,
		icon: CheckCircle,
	},
	degraded: {
		label: "May not work fully",
		description: "Some checks failed, so some of its tools may not work.",
		variant: "secondary" as const,
		icon: WarningCircle,
	},
	unhealthy: {
		label: "Not working right now",
		description: "Its latest check failed, so it may not work if you add it.",
		variant: "error" as const,
		icon: XCircle,
	},
	requires_auth: {
		label: "Needs sign-in",
		description: "You sign in to this app's account after you add it.",
		variant: "outline" as const,
		icon: Shield,
	},
	blocked: {
		label: "Check was blocked",
		description:
			"The provider blocked Tedix's check, so it isn't confirmed to work.",
		variant: "error" as const,
		icon: XCircle,
	},
	unsupported: {
		label: "Can't be checked",
		description: "Tedix can't check this app automatically yet.",
		variant: "outline" as const,
		icon: WarningCircle,
	},
	unknown: {
		label: "Not checked",
		description: "Tedix hasn't checked this app yet.",
		variant: "outline" as const,
		icon: Pulse,
	},
};

export function CatalogHealthBadge({ status }: { status: string | null }) {
	const config =
		CATALOG_HEALTH[status as keyof typeof CATALOG_HEALTH] ??
		CATALOG_HEALTH.unknown;
	const Icon = config.icon;
	return (
		<Badge
			variant={config.variant}
			className="gap-1"
			title={config.description}
		>
			<Icon aria-hidden className="size-3" />
			{config.label}
		</Badge>
	);
}
