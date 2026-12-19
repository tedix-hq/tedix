import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import type { osApi } from "@/lib/api";
import { formatDateTime } from "@/lib/time";
import { McpAccessDetails, organizationList } from "./mcp-access-details";

export type McpSignIn = Awaited<
	ReturnType<typeof osApi.organizations.listMcpSignIns>
>["items"][number];

function signInDeviceLabel(device: string | null) {
	switch (device) {
		case "app":
			return "App";
		case "browser":
			return "Browser";
		default:
			return "Device not reported";
	}
}

function formatSignInDate(value: string | null) {
	if (!value) return "Never";
	const date = new Date(value);
	return Number.isNaN(date.getTime())
		? value
		: formatDateTime(date, {
				year: "numeric",
				month: "short",
				day: "numeric",
			});
}

export function signInClientName(item: McpSignIn) {
	return item.clientName ?? "Unnamed agent";
}

export function McpSignInCard({
	item,
	onRevoke,
	pending,
	organizationNames = {},
}: {
	item: McpSignIn;
	onRevoke: () => void;
	pending: boolean;
	organizationNames?: Record<string, string>;
}) {
	return (
		<div className="grid gap-2">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="grid min-w-0 gap-0.5">
					<Text weight="medium">{signInClientName(item)}</Text>
					<Text role="caption" tone="secondary">
						{signInDeviceLabel(item.device)} ·{" "}
						{item.serverSlug ?? item.mcpServerId} · Last used{" "}
						{formatSignInDate(item.lastUsedAt)}
					</Text>
				</div>
				<Button
					size="sm"
					variant="secondary"
					disabled={pending}
					aria-label={`End this ${signInClientName(item)} sign-in`}
					onClick={onRevoke}
				>
					End this sign-in
				</Button>
			</div>
			<Text role="caption" tone="secondary">
				Organizations:{" "}
				{organizationList(item.selectedTenantIds, organizationNames)} · Signed
				in {formatSignInDate(item.createdAt)}
			</Text>
			<McpAccessDetails
				label="Sign-in details"
				clientId={item.clientId}
				mcpServerId={item.mcpServerId}
			/>
		</div>
	);
}
