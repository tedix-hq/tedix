import { useQuery } from "@tanstack/react-query";
import { Link as RouterLink } from "@tanstack/react-router";
import type { App } from "@tedix/api-contract/schemas/app";
import type { AppWithTools } from "@tedix/api-contract/schemas/app-tools";
import {
	catalogMcpIsSignInFree,
	type McpHealthToolInventory,
} from "@tedix/api-contract/schemas/mcp-health";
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
import { formatCount, sentenceCase } from "@/lib/format";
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

type LiveTool = NonNullable<McpHealthToolInventory["tools"]>[number];

/** Some servers repeat the app prefix in the title: "shop__Get Offers". */
function withoutAppPrefix(value: string): string {
	const separator = value.lastIndexOf("__");
	return separator < 0 ? value : value.slice(separator + 2);
}

/** Prefer a server title unless it just repeats the tool ID. */
export function liveToolLabel(tool: Pick<LiveTool, "name" | "title">): string {
	const name = withoutAppPrefix(tool.name);
	const title = withoutAppPrefix(tool.title?.trim() ?? "").trim();
	if (title && title !== name) return title;
	return sentenceCase(
		name
			.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
			.replace(/[_.-]+/g, " ")
			.trim()
			.toLowerCase(),
	);
}

function TryInChatButton({ app, tool }: { app: App; tool: LiveTool }) {
	return (
		<Button
			size="sm"
			variant="outline"
			nativeButton={false}
			aria-label={`Try ${liveToolLabel(tool)} in Chat`}
			render={
				<RouterLink
					to="/chat"
					search={{
						prompt: `Show me a small example of "${liveToolLabel(tool)}" with ${app.name}. Only look things up and change nothing. Ask me for anything you need to know first.`,
					}}
				/>
			}
		>
			Try in Chat
		</Button>
	);
}

/**
 * A sign-in-free app in plain words: whether it is ready, how to use it in
 * Chat and what it can do. Tool ids, model instructions and the public MCP
 * address stay under "Technical details" on the Tools tab.
 */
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
	const canTry = (tool: LiveTool) =>
		ready &&
		canStartChat &&
		tool.readOnly &&
		/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name);
	const status = health.isFetching
		? "Checking connection…"
		: health.isError || !health.data
			? "Connection could not be checked"
			: !health.data.allPassed
				? "Connection needs attention"
				: ready
					? tested
						? "Connection works · No sign-in needed"
						: "Ready to use · No sign-in needed"
					: inventory
						? "This app returned nothing to use yet"
						: "Could not check what this app can do";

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
			{health.isError && (
				<AppTabError title="This app could not be checked" query={health} />
			)}
			{health.data && !health.data.allPassed && (
				<Text as="p" role="body" tone="secondary" className="m-0">
					{health.data.checks.find((check) => !check.passed)?.detail}
				</Text>
			)}
			{overview && ready && (
				<AppTabHeader
					title="Use it in Chat"
					description={`Open Chat and ask in your own words. The agent uses ${app.name} when your request needs it.`}
					actions={
						canStartChat && (
							<Button
								size="sm"
								nativeButton={false}
								render={
									<RouterLink
										to="/chat"
										search={{ prompt: `Use ${app.name} to ` }}
									/>
								}
							>
								Open Chat
							</Button>
						)
					}
				/>
			)}
			<AppTabHeader
				id="app-live-tools-title"
				title="What it can do"
				count={
					inventory
						? `${formatCount(tools.length)}${inventory.truncated ? "+" : ""}`
						: undefined
				}
				description={
					inventory?.truncated
						? "This list reached the discovery limit. The app may do more."
						: undefined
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
							{tools.length > visibleTools.length ? "See all" : "See details"}
						</Button>
					)
				}
			/>
			{visibleTools.length > 0 && (
				<Collection>
					{visibleTools.map((tool) => (
						<div
							key={tool.name}
							className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-3"
						>
							<Text as="span" role="body" className="min-w-0 break-words">
								{liveToolLabel(tool)}
							</Text>
							{canTry(tool) && <TryInChatButton app={app} tool={tool} />}
						</div>
					))}
				</Collection>
			)}
			{!overview && (tools.length > 0 || ready) && (
				<Collapsible>
					<CollapsibleDefaultTrigger className="group/disclosure">
						Technical details
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<div className="grid gap-4 pt-2">
							{tools.length > 0 && (
								<Collection aria-label="Tool ids and instructions">
									{tools.map((tool) => (
										<div
											key={tool.name}
											className="grid min-w-0 gap-1 p-3 break-words"
										>
											<Text as="code" role="label">
												{tool.name}
											</Text>
											{tool.description && (
												<Text
													as="p"
													role="body"
													tone="secondary"
													className="m-0"
												>
													{tool.description}
												</Text>
											)}
										</div>
									))}
								</Collection>
							)}
							{ready && (
								<div className="grid gap-2">
									<Text as="p" role="body" tone="secondary" className="m-0">
										To use this app in another AI tool that supports MCP, such
										as Claude or ChatGPT, add this address. No sign-in is
										required.
									</Text>
									<ClipboardText
										className="max-w-full"
										size="sm"
										text={publicAddress}
										labels={{ copyAction: "Copy public MCP address" }}
									/>
								</div>
							)}
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</PageSection>
	);
}
