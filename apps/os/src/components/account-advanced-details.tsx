import { formatCount } from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { connectionAccountMode } from "@tedix/api-contract/utils/connection-account-mode";
import type { ReactNode } from "react";
import {
	accountLabel,
	accountName,
	friendlyProviderName,
	humanizeAppSlug,
	type Reference,
	type ServiceHealth,
} from "@/components/account-list-model";
import type { AccountListProps } from "@/components/account-list-props";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { normalizeConsentPermissions } from "@/shared/consent-permissions";

function connectionServiceSummary(
	serviceHealth: ServiceHealth | undefined,
): string {
	if (!serviceHealth) return "MCP service not checked";
	if (serviceHealth.status === "checking") return "Checking MCP service…";
	if (serviceHealth.status === "error") {
		return `MCP check unavailable${serviceHealth.checkedAt ? ` · Checked ${formatDateTime(new Date(serviceHealth.checkedAt))}` : ""}`;
	}
	const status =
		serviceHealth.status === "healthy" ? "MCP healthy" : "MCP service issue";
	const inventory =
		serviceHealth.toolCount == null
			? "tool inventory unavailable"
			: `${formatCount(serviceHealth.toolCount)} live ${serviceHealth.toolCount === 1 ? "tool" : "tools"}`;
	return `${status} · ${inventory}${serviceHealth.checkedAt ? ` · Checked ${formatDateTime(new Date(serviceHealth.checkedAt))}` : ""}`;
}

/** Recent real calls, as the gateway saw them; "" when none were recorded. */
function upstreamCallSummary(
	health: NonNullable<Reference["upstreamHealth"]> | undefined,
): string {
	if (!health || health.state === "unknown") return "No calls yet";
	const when = (iso: string | null) => {
		const date = iso ? new Date(iso) : null;
		return date && !Number.isNaN(date.getTime()) ? formatDateTime(date) : null;
	};
	const parts = [
		health.state === "failing" ? "Failing" : "Working",
		health.lastSuccessAt
			? `last success ${when(health.lastSuccessAt) ?? "unknown"}`
			: "no success yet",
		health.medianLatencyMs == null
			? null
			: `median ${formatCount(health.medianLatencyMs)} ms over ${formatCount(health.sampleCount)} ${health.sampleCount === 1 ? "call" : "calls"}`,
	];
	if (health.lastError)
		parts.push(
			`last error: ${health.lastError}${when(health.lastErrorAt) ? ` (${when(health.lastErrorAt)})` : ""}`,
		);
	return parts.filter(Boolean).join(" · ");
}

function DetailRow({ term, children }: { term: string; children: ReactNode }) {
	return (
		<div className="grid gap-0.5 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4">
			<dt className="text-kumo-subtle type-tedix-label">{term}</dt>
			<dd className="m-0 min-w-0 break-words text-kumo-default type-tedix-body">
				{children}
			</dd>
		</div>
	);
}

export function MoreDetails({
	row,
	props,
}: {
	row: ConnectionInventoryRow;
	props: AccountListProps;
}) {
	const { provider } = row;
	const mode = connectionAccountMode(provider);
	const scopes = normalizeConsentPermissions(
		row.connection?.scopes ?? [],
		provider.credentialProfile?.scopeGroups ?? [],
	);
	const appsBySlug = new Map(
		row.references.map((ref) => [
			ref.appSlug,
			ref.appName?.trim() || humanizeAppSlug(ref.appSlug),
		]),
	);
	const slugs = [...appsBySlug.keys()].sort();
	const checking = slugs.some(
		(slug) => props.serviceHealth[slug]?.status === "checking",
	);
	const connectedBy =
		props.owner === "organization" ? row.connection?.connectedByEmail : null;

	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<dl className="m-0 grid gap-3 pt-2">
					<DetailRow term="Sign-in method">
						{provider.connectionType === "api_key"
							? "API key"
							: `OAuth${provider.registrationMode ? ` (${provider.registrationMode})` : ""}`}
					</DetailRow>
					{connectedBy && (
						<DetailRow term="Connected by">{connectedBy}</DetailRow>
					)}
					{accountName(row) && (
						<DetailRow term="Account name">{accountName(row)}</DetailRow>
					)}
					{provider.description && (
						<DetailRow term="Provider note">{provider.description}</DetailRow>
					)}
					<DetailRow term="App">
						<span title={provider.appId}>{friendlyProviderName(provider)}</span>
					</DetailRow>
					{row.connectionInstanceId && (
						<DetailRow term="Connection">
							<span title={row.connectionInstanceId}>{accountLabel(row)}</span>
						</DetailRow>
					)}
					{scopes.length > 0 && (
						<DetailRow term="Permissions granted">
							<div className="flex flex-wrap gap-1">
								{scopes.map(({ name }) => (
									<Badge
										key={name}
										variant="outline"
										className="max-w-full wrap-anywhere whitespace-normal"
									>
										{name}
									</Badge>
								))}
							</div>
						</DetailRow>
					)}
					<DetailRow term="Account policy">
						<div className="grid gap-1.5">
							{props.owner === "organization" &&
							props.onAccountModeChange &&
							provider.availableAccountModes.length > 1 ? (
								<Select
									disabled={!props.canManage(row) || props.isAccountModePending}
									value={mode.mode}
									onValueChange={(value) => {
										if (value && value !== mode.mode)
											props.onAccountModeChange?.(provider, value);
									}}
								>
									<SelectTrigger
										aria-label={`Accounts allowed for ${friendlyProviderName(provider)}`}
									>
										<SelectValue>
											{mode.mode === "single"
												? "Allow one account"
												: "Allow multiple accounts"}
										</SelectValue>
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="single">Allow one account</SelectItem>
										<SelectItem value="multiple">
											Allow multiple accounts
										</SelectItem>
									</SelectContent>
								</Select>
							) : (
								<span>
									{mode.mode === "single" ? "One account" : "Multiple accounts"}
								</span>
							)}
							<Text role="label" tone="secondary">
								{mode.reason}
							</Text>
						</div>
					</DetailRow>
					{slugs.length > 0 && (
						<>
							<DetailRow term="App identifiers">
								<span
									data-connection-app-identifiers
									className="block min-w-0 wrap-anywhere"
								>
									{slugs.join(", ")}
								</span>
							</DetailRow>
							<DetailRow term="MCP services">
								<div
									data-connection-service-health
									className="grid min-w-0 gap-2 wrap-anywhere"
								>
									<Button
										size="sm"
										variant="outline"
										className="w-fit"
										loading={checking}
										disabled={checking}
										onClick={() => props.onCheckService(slugs)}
									>
										Check MCP services
									</Button>
									<Text role="label" tone="secondary">
										This checks the MCP protocol only.
									</Text>
									{slugs.map((slug) => {
										const health = props.serviceHealth[slug];
										return (
											<div key={slug}>
												<Text role="label" weight="medium">
													{appsBySlug.get(slug)}
												</Text>
												<Text role="label" tone="secondary">
													{connectionServiceSummary(health)}
												</Text>
												<Text role="label" tone="secondary">
													{upstreamCallSummary(
														row.references.find((ref) => ref.appSlug === slug)
															?.upstreamHealth,
													)}
												</Text>
												{health?.detail && (
													<Text role="label" tone="secondary">
														{health.detail}
													</Text>
												)}
											</div>
										);
									})}
								</div>
							</DetailRow>
						</>
					)}
				</dl>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
