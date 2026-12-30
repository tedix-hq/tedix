import { useQuery } from "@tanstack/react-query";
import { Link as RouterLink } from "@tanstack/react-router";
import type { App } from "@tedix/api-contract/schemas/app";
import type { AppWithTools } from "@tedix/api-contract/schemas/app-tools";
import { catalogMcpIsSignInFree } from "@tedix/api-contract/schemas/mcp-health";
import { useState } from "react";
import { AppTabError, AppTabHeader } from "@/components/app-detail-tab-shared";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Collection, PageSection } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { formatCount } from "@/lib/format";
import { appLiveToolHealthQueryOptions } from "@/lib/query-options/apps";
import { useWorkspaceMenuPermissions } from "@/lib/use-workspace-menu-permissions";

export function signInFreeCatalogMcpAddress({
	app,
	catalogMcp,
}: Pick<AppWithTools, "app" | "catalogMcp">): string | undefined {
	const config = app?.metadata?.mcpConfig;
	if (
		catalogMcpIsSignInFree(catalogMcp) &&
		config?.aggregateApps?.length === 1 &&
		!config.connectionProviderId &&
		!config.tenantMcpEndpointRequired &&
		!config.tenantMcpBinding &&
		!config.codeMode &&
		!config.aggregateApps[0]?.connectionProviderId
	)
		return catalogMcp?.mcpEndpointNormalized ?? undefined;
}

const OVERVIEW_TOOL_LIMIT = 5;

export function AppLiveTools({
	app,
	publicAddress,
	overview = false,
}: {
	app: App;
	publicAddress: string;
	overview?: boolean;
}) {
	const health = useQuery(appLiveToolHealthQueryOptions(app.slug));
	const { canBuild: canStartChat } = useWorkspaceMenuPermissions();
	// Set once a person presses Test connection, so a passed test reads
	// differently from the line the page opened with.
	const [tested, setTested] = useState(false);
	const inventory = health.data?.inventory;
	const tools = inventory?.tools ?? [];
	const ready = health.data?.allPassed && tools.length > 0;
	const visibleTools = overview ? tools.slice(0, OVERVIEW_TOOL_LIMIT) : tools;
	const status = health.isFetching
		? "Checking connection…"
		: health.isError || !health.data
			? "Connection could not be checked"
			: !health.data.allPassed
				? "Connection needs attention"
				: ready
					? tested
						? "Connection works · No sign-in required"
						: "Ready · No sign-in required"
					: inventory
						? "No live tools returned"
						: "Live tools could not be verified";

	return (
		<PageSection aria-labelledby="app-live-tools-title">
			<Surface className="flex flex-wrap items-center justify-between gap-3 p-4">
				<Text as="p" role="body" className="m-0" aria-live="polite">
					{status}
				</Text>
				<Button
					size="sm"
					variant="outline"
					disabled={health.isFetching}
					onClick={() => void health.refetch().then(() => setTested(true))}
				>
					Test connection
				</Button>
			</Surface>
			<AppTabHeader
				id="app-live-tools-title"
				title="Live tools"
				count={
					inventory
						? `${formatCount(tools.length)}${inventory.truncated ? "+" : ""}`
						: undefined
				}
				description={
					inventory?.truncated
						? "This list reached the discovery limit. The app may offer more tools."
						: "What Tedix can do with this app."
				}
				actions={
					overview &&
					tools.length > 0 && (
						<Button
							size="sm"
							variant="outline"
							nativeButton={false}
							render={
								<RouterLink
									to="/apps/$appId/tools"
									params={{ appId: app.id }}
								/>
							}
						>
							View all tools
						</Button>
					)
				}
			/>
			{health.isError && (
				<AppTabError title="Live tools could not be refreshed" query={health} />
			)}
			{health.data && !health.data.allPassed && (
				<Text as="p" role="body" tone="secondary" className="m-0">
					{health.data.checks.find((check) => !check.passed)?.detail}
				</Text>
			)}
			{visibleTools.length > 0 && (
				<Collection>
					{visibleTools.map((tool) => (
						<div
							key={tool.name}
							className="flex min-w-0 flex-wrap items-start justify-between gap-3 p-3"
						>
							<div className="grid min-w-0 flex-1 gap-1 break-words">
								<Text as="strong" role="label">
									{tool.name}
								</Text>
								{tool.description && (
									<Text as="p" role="body" tone="secondary" className="m-0">
										{tool.description}
									</Text>
								)}
							</div>
							{ready &&
								canStartChat &&
								tool.readOnly &&
								/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name) && (
									<Button
										size="sm"
										variant="outline"
										nativeButton={false}
										aria-label={`Try ${tool.name} in Chat`}
										render={
											<RouterLink
												to="/chat"
												search={{
													prompt: `Show me a small example with ${app.name} (${tool.name}). Only look things up and change nothing. Ask me for anything you need to know first.`,
												}}
											/>
										}
									>
										Try in Chat
									</Button>
								)}
						</div>
					))}
				</Collection>
			)}
			{ready && (
				<Collapsible>
					<CollapsibleDefaultTrigger className="group/disclosure">
						Use in another AI tool
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<Text as="p" role="body" tone="secondary" className="my-2">
							Add this address to an AI tool that supports MCP, such as Claude
							or ChatGPT. No sign-in is required.
						</Text>
						<ClipboardText
							className="max-w-full"
							size="sm"
							text={publicAddress}
							labels={{ copyAction: "Copy public MCP address" }}
						/>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</PageSection>
	);
}
