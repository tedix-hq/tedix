import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { Badge } from "@/components/kumo/badge";

function tediStatusBadge(status: TediType["status"]): {
	label: string;
	variant: "success" | "info" | "warning" | "error" | "secondary";
} {
	switch (status) {
		case "active":
			return { label: "Active", variant: "success" };
		case "provisioning":
			return { label: "Setting up", variant: "info" };
		case "paused":
			return { label: "Paused", variant: "warning" };
		case "error":
			return { label: "Needs attention", variant: "error" };
		default:
			return { label: "Status not recorded", variant: "secondary" };
	}
}

export function TediStatusBadge({ status }: { status: TediType["status"] }) {
	const badge = tediStatusBadge(status);
	return <Badge variant={badge.variant}>{badge.label}</Badge>;
}
