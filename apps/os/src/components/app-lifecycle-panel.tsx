import { DotsThree } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Link as RouterLink } from "@tanstack/react-router";
import type { App } from "@tedix/api-contract/schemas/app";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { ReactNode } from "react";
import { useState } from "react";
import { AppGatewayMembership } from "@/components/app-gateway-membership";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { cn } from "@/components/kumo/cn";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { formatCount } from "@/lib/format";
import {
	appGatewayMembershipQueryOptions,
	installedAppEligibilityQueryOptions,
} from "@/lib/query-options/apps";
import { connectionsOverviewQueryOptions } from "@/lib/query-options/connections";
import { osDirectReadApi } from "@/lib/api";
import { useCanManageApps } from "@/lib/app-permissions";
import { errorMessage } from "@/lib/orpc-error";

export function appConnectionRows(
	app: Pick<App, "id" | "slug" | "metadata">,
	rows: ConnectionInventoryRow[],
): ConnectionInventoryRow[] {
	const aggregateSlugs = new Set(
		(app.metadata?.mcpConfig?.aggregateApps ?? []).map((entry) =>
			entry.slug.trim().toLowerCase(),
		),
	);
	return rows.filter((row) =>
		row.references.some(
			(reference) =>
				reference.appId === app.id ||
				reference.appSlug === app.slug ||
				aggregateSlugs.has(reference.appSlug.trim().toLowerCase()),
		),
	);
}

function LifecycleFact({
	label,
	value,
	hint,
	className,
}: {
	label: string;
	value: string;
	/** Shown only when the state needs someone to act. */
	hint?: string | null;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"grid min-w-0 content-start gap-0.5 px-3 py-2.5",
				className,
			)}
		>
			<Text as="dt" role="label" tone="secondary">
				{label}
			</Text>
			<dd className="m-0 grid gap-0.5">
				<Text as="strong" weight="medium">
					{value}
				</Text>
				{hint ? (
					<Text as="span" role="body" tone="secondary">
						{hint}
					</Text>
				) : null}
			</dd>
		</div>
	);
}

function LifecycleExplanation({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<div className="grid gap-0.5">
			<Text as="dt" role="label" tone="secondary">
				{label}
			</Text>
			<Text as="dd" role="body" className="m-0">
				{children}
			</Text>
		</div>
	);
}

export function AppLifecyclePanel({ app }: { app: App }) {
	const canManage = useCanManageApps();
	const organizationConnections = useQuery(
		connectionsOverviewQueryOptions({
			scope: "organization",
			q: "",
			status: "all",
			limit: 100,
			offset: 0,
		}),
	);
	const personalConnections = useQuery(
		connectionsOverviewQueryOptions({
			scope: "personal",
			q: "",
			status: "all",
			limit: 100,
			offset: 0,
		}),
	);
	const eligibility = useQuery(installedAppEligibilityQueryOptions());
	const membership = useQuery(appGatewayMembershipQueryOptions(app.id));
	const [serviceCheck, setServiceCheck] = useState<{
		status: "checking" | "healthy" | "issue" | "error";
		detail: string;
		toolCount: number | null;
	} | null>(null);

	const orgRows = appConnectionRows(
		app,
		organizationConnections.data?.rows ?? [],
	);
	const personalRows = appConnectionRows(
		app,
		personalConnections.data?.rows ?? [],
	);
	const connectedOrg = orgRows.some(
		(row) =>
			row.accountState === "present" && row.connection?.status === "connected",
	);
	const connectedPersonal = personalRows.some(
		(row) =>
			row.accountState === "present" && row.connection?.status === "connected",
	);
	const governance = eligibility.data?.find((entry) => entry.appId === app.id);
	const providerQuery =
		app.metadata?.mcpConfig?.aggregateApps?.[0]?.slug ?? app.slug;

	const checkService = async () => {
		setServiceCheck({
			status: "checking",
			detail: "Running protocol checks and live tool discovery…",
			toolCount: serviceCheck?.toolCount ?? null,
		});
		try {
			const result = await osDirectReadApi.mcpHealth.run({
				appSlug: app.slug,
				authStrategy: "auto",
				tasksExtension: "ignore",
			});
			setServiceCheck({
				status: result.allPassed ? "healthy" : "issue",
				detail: result.allPassed
					? `${result.passCount} protocol checks passed.`
					: `${result.failCount} of ${result.passCount + result.failCount} protocol checks failed.`,
				toolCount: result.toolCount,
			});
		} catch (error) {
			setServiceCheck({
				status: "error",
				detail: errorMessage(error, "The MCP check could not run. Try again."),
				toolCount: null,
			});
		}
	};

	const connectionValue =
		organizationConnections.isPending || personalConnections.isPending
			? "Checking accounts"
			: organizationConnections.isError || personalConnections.isError
				? "Account state unavailable"
				: connectedOrg
					? connectedPersonal
						? "Organization and personal accounts connected"
						: "Organization account connected"
					: connectedPersonal
						? "Personal account connected"
						: orgRows.length + personalRows.length > 0
							? "Connection needs attention"
							: "No account requirement discovered";
	const isGateway = membership.data?.gateway?.id === app.id;
	const gatewayValue = membership.isPending
		? "Checking membership"
		: membership.isError
			? "Gateway state unavailable"
			: isGateway
				? "This app is the unified gateway"
				: membership.data?.enabled
					? "Available in unified gateway"
					: "Not in unified gateway";
	// Readiness covers required connections, so a "ready" badge cannot read as
	// met while the account state above says the connection needs attention.
	const accountNeedsSetup = connectionValue === "Connection needs attention";
	const governanceValue = eligibility.isPending
		? "Checking readiness"
		: eligibility.isError
			? "Readiness unavailable"
			: governance?.badge === "ready" && !accountNeedsSetup
				? "Requirements met"
				: governance?.badge === "plan_upgrade"
					? "Plan upgrade needed"
					: governance
						? "Setup needed"
						: "Readiness not checked";
	const healthValue = !serviceCheck
		? "MCP service not checked"
		: serviceCheck.status === "checking"
			? "Checking MCP service"
			: serviceCheck.status === "healthy"
				? "MCP healthy"
				: serviceCheck.status === "issue"
					? "MCP service issue"
					: "MCP check unavailable";

	return (
		<div className="grid gap-4">
			<PageSection aria-labelledby="app-lifecycle-title">
				<SectionHeader>
					<SectionHeading>
						<SectionTitle id="app-lifecycle-title">App lifecycle</SectionTitle>
					</SectionHeading>
				</SectionHeader>
				<div className="grid gap-3">
					<Surface
						render={<dl />}
						aria-label="App lifecycle states"
						className="m-0 grid overflow-hidden md:grid-cols-2"
					>
						<LifecycleFact
							label="Installation"
							value="Installed for this organization"
							className="md:border-kumo-hairline md:border-r"
						/>
						<LifecycleFact
							label="Account"
							value={connectionValue}
							hint={
								connectionValue === "Connection needs attention"
									? "Reconnect the account in Connections."
									: null
							}
							className="border-kumo-hairline border-t md:border-t-0"
						/>
						<LifecycleFact
							label="Unified gateway"
							value={gatewayValue}
							className="border-kumo-hairline border-t md:border-r"
						/>
						<LifecycleFact
							label="Readiness"
							value={governanceValue}
							hint={
								governance?.badge === "plan_upgrade"
									? "Upgrade the plan to use this app."
									: governance &&
										  (governance.badge !== "ready" || accountNeedsSetup)
										? "Finish the required connections or scopes."
										: null
							}
							className="border-kumo-hairline border-t"
						/>
						<LifecycleFact
							label="MCP health"
							value={healthValue}
							hint={
								serviceCheck?.status === "issue" ||
								serviceCheck?.status === "error"
									? serviceCheck.detail
									: null
							}
							className="border-kumo-hairline border-t md:border-r"
						/>
						<LifecycleFact
							label="Available tools"
							value={
								serviceCheck?.toolCount == null
									? "Live inventory not checked"
									: `${formatCount(serviceCheck.toolCount)} live ${serviceCheck.toolCount === 1 ? "tool" : "tools"}`
							}
							className="border-kumo-hairline border-t"
						/>
					</Surface>
					<Collapsible>
						<CollapsibleDefaultTrigger className="group/disclosure">
							What these states mean
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<dl className="m-0 grid gap-2 pt-2">
								<LifecycleExplanation label="Installation">
									The app record belongs to this organization. Installing it
									never connects anyone&apos;s personal account.
								</LifecycleExplanation>
								<LifecycleExplanation label="Account">
									Organization accounts may be shared by policy; personal
									accounts stay with the person who connected them.
								</LifecycleExplanation>
								<LifecycleExplanation label="Unified gateway">
									Gateway membership controls discovery. It does not create
									credentials or grant scopes.
								</LifecycleExplanation>
								<LifecycleExplanation label="Readiness">
									Checks required connections, scopes, plan, entitlements and
									tool policy.
								</LifecycleExplanation>
								<LifecycleExplanation label="MCP health">
									A service test checks the app&apos;s MCP endpoint.
								</LifecycleExplanation>
								<LifecycleExplanation label="Available tools">
									Counted from live discovery, not a stored list.
								</LifecycleExplanation>
							</dl>
						</CollapsibleDefaultContent>
					</Collapsible>
					<div
						className="flex flex-wrap items-center gap-2"
						role="group"
						aria-label="App lifecycle actions"
					>
						<Button
							size="sm"
							onClick={() => void checkService()}
							disabled={serviceCheck?.status === "checking"}
						>
							{serviceCheck?.status === "checking"
								? "Testing…"
								: "Test connection"}
						</Button>
						<Button
							size="sm"
							variant="outline"
							nativeButton={false}
							render={
								<RouterLink
									to="/admin/connections"
									search={{ q: providerQuery, status: "used" }}
								/>
							}
						>
							Connect
						</Button>
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										aria-label="More app lifecycle actions"
										size="icon-sm"
										variant="outline"
									/>
								}
							>
								<DotsThree size={16} weight="bold" />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								<DropdownMenuLinkItem
									href={`/admin/connections?q=${encodeURIComponent(providerQuery)}&status=used`}
								>
									Manage scopes
								</DropdownMenuLinkItem>
								<DropdownMenuLinkItem href={`/apps/${app.id}/tools`}>
									View tools
								</DropdownMenuLinkItem>
								<DropdownMenuSeparator />
								<DropdownMenuLinkItem
									href={`/apps/${app.id}/settings#app-danger-zone`}
									variant="danger"
								>
									Remove app
								</DropdownMenuLinkItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				</div>
			</PageSection>
			<AppGatewayMembership appId={app.id} canManage={canManage} />
		</div>
	);
}
