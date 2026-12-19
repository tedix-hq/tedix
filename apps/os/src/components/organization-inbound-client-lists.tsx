import type {
	InboundClientInventoryItem,
	McpInboundClientPolicy,
} from "@tedix/api-contract/schemas/mcp-grant";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Collection } from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Text } from "@/components/kumo/text";
import { formatDateTime } from "@/lib/time";
import {
	isClientAllowed,
	isLive,
	sameClient,
	TEMPORARY_ALLOW_DAYS,
	type InboundClientPolicyEntry,
} from "./organization-inbound-client-policy";

const STATUS_COPY = {
	allowed: { label: "On the list", variant: "success" },
	unlisted: { label: "Not on the list", variant: "secondary" },
	blocked: { label: "Blocked", variant: "error" },
} as const;

function formatDate(value: string) {
	const date = new Date(value);
	return Number.isNaN(date.getTime())
		? value
		: formatDateTime(date, {
				year: "numeric",
				month: "short",
				day: "numeric",
			});
}

export function AllowedInboundClients({
	entries,
	items,
	serverLabel,
	disabled,
	onRemove,
}: {
	entries: InboundClientPolicyEntry[];
	items: InboundClientInventoryItem[];
	serverLabel: (mcpServerId: string) => string;
	disabled: boolean;
	onRemove: (entry: InboundClientPolicyEntry) => void;
}) {
	return (
		<div className="space-y-2">
			<Text as="h3" role="body" weight="medium">
				Allowed apps
			</Text>
			{entries.length === 0 ? (
				<Text role="label" tone="secondary">
					No apps on the list yet. Allow one from the apps seen below or add it
					by its ID.
				</Text>
			) : (
				<SettingsRows>
					<Collection appearance="inline" aria-label="Allowed apps">
						{entries.map((entry) => {
							const name =
								items.find((item) => sameClient(item, entry))?.clientName ??
								entry.clientId;
							return (
								<li key={`${entry.mcpServerId} ${entry.clientId}`}>
									<SettingsRow
										title={name}
										description={
											<>
												<span className="block font-mono [overflow-wrap:anywhere]">
													{entry.clientId}
												</span>
												<span className="block">
													Through {serverLabel(entry.mcpServerId)}
													{entry.expiresAt
														? isLive(entry)
															? ` · allowed until ${formatDate(entry.expiresAt)}`
															: ` · expired ${formatDate(entry.expiresAt)}`
														: ""}
													{entry.note ? ` · ${entry.note}` : ""}
												</span>
											</>
										}
									>
										<Button
											variant="secondary"
											disabled={disabled}
											aria-label={`Remove ${name}`}
											onClick={() => onRemove(entry)}
										>
											Remove
										</Button>
									</SettingsRow>
								</li>
							);
						})}
					</Collection>
				</SettingsRows>
			)}
		</div>
	);
}

export function RecentInboundClients({
	items,
	policy,
	disabled,
	onAllow,
}: {
	items: InboundClientInventoryItem[];
	policy: McpInboundClientPolicy;
	disabled: boolean;
	onAllow: (item: InboundClientInventoryItem) => void;
}) {
	return (
		<div className="space-y-2">
			<Text as="h3" role="body" weight="medium">
				Apps seen recently
			</Text>
			{items.length === 0 ? (
				<Text role="label" tone="secondary">
					No outside app has connected to this organization yet.
				</Text>
			) : (
				<SettingsRows>
					<Collection appearance="inline" aria-label="Apps seen recently">
						{items.map((item) => {
							const allowed = isClientAllowed(policy, item);
							const copy = allowed
								? STATUS_COPY.allowed
								: policy.mode === "enforce"
									? STATUS_COPY.blocked
									: STATUS_COPY.unlisted;
							const last = item.lastAttempt;
							const details = [
								`Through ${item.serverSlug ?? item.mcpServerId}`,
								item.connectedPeople === 1
									? "1 person connected"
									: `${item.connectedPeople} people connected`,
								last
									? `last ${last.stage === "consent" ? "asked to connect" : "used"} ${formatDate(last.at)}${last.allowed ? "" : " and was blocked"}`
									: item.lastGrantedAt
										? `connected ${formatDate(item.lastGrantedAt)}`
										: null,
								last && last.denied > 0
									? `${last.denied} blocked ${last.denied === 1 ? "request" : "requests"}`
									: null,
							].filter(Boolean);
							return (
								<li key={`${item.mcpServerId} ${item.clientId}`}>
									<SettingsRow
										title={
											<span className="flex flex-wrap items-center gap-2">
												{item.clientName ?? "Unnamed app"}
												<Badge variant={copy.variant}>{copy.label}</Badge>
											</span>
										}
										description={
											<>
												<span className="block font-mono [overflow-wrap:anywhere]">
													{item.clientId}
												</span>
												<span className="block">{details.join(" · ")}</span>
											</>
										}
									>
										{!allowed && (
											<Button
												variant="secondary"
												disabled={disabled}
												aria-label={`Allow ${item.clientName ?? item.clientId}`}
												onClick={() => onAllow(item)}
											>
												{item.clientKind === "cimd"
													? "Allow"
													: `Allow for ${TEMPORARY_ALLOW_DAYS} days`}
											</Button>
										)}
									</SettingsRow>
								</li>
							);
						})}
					</Collection>
				</SettingsRows>
			)}
		</div>
	);
}
