import { Link as RouterLink } from "@tanstack/react-router";
import type { App } from "@tedix/api-contract/schemas/app";
import type { ReactNode } from "react";
import { GatewayClientGuides } from "@/components/app-gateway-client-guides";
import { GatewayHealth } from "@/components/app-gateway-health";
import { GatewayMemberships } from "@/components/app-gateway-memberships";
import { mcpEndpointHost } from "@/components/app-widget-preview";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";

function AdvancedFact({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<div className="grid min-w-0 gap-0.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-4">
			<Text as="dt" role="label" tone="secondary">
				{label}
			</Text>
			<Text
				as="dd"
				role="body"
				className="m-0 min-w-0 [overflow-wrap:anywhere]"
			>
				{children}
			</Text>
		</div>
	);
}

function AdvancedSection({
	app,
	tools,
}: {
	app: App;
	tools: { enabled: number; total: number };
}) {
	const authMode = app.metadata?.mcpConfig?.authMode;
	return (
		<Collapsible data-gateway-advanced="">
			<CollapsibleDefaultTrigger className="group/disclosure">
				Advanced
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<div className="grid gap-4 pt-3">
					<Text as="p" role="body" tone="secondary" className="m-0 max-w-2xl">
						Technically this is an MCP server (Model Context Protocol, the open
						standard AI tools use to connect to apps). It combines the apps
						above into one server, so people add one connection instead of one
						per app.
					</Text>
					<dl className="m-0 grid gap-3">
						<AdvancedFact label="Server name">
							<code>{app.slug}</code>
						</AdvancedFact>
						<AdvancedFact label="Host">
							<code>{mcpEndpointHost(app)}</code>
						</AdvancedFact>
						{authMode ? (
							<AdvancedFact label="Sign-in method">{authMode}</AdvancedFact>
						) : null}
						{app.visibility ? (
							<AdvancedFact label="Visibility">{app.visibility}</AdvancedFact>
						) : null}
						<AdvancedFact label="Own tools">
							{tools.enabled} of {tools.total} on
						</AdvancedFact>
					</dl>
					<div className="flex flex-wrap gap-2">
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
							Tools
						</Button>
						<Button
							size="sm"
							variant="outline"
							nativeButton={false}
							render={
								<RouterLink
									to="/apps/$appId/settings"
									params={{ appId: app.id }}
								/>
							}
						>
							Settings
						</Button>
					</div>
				</div>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}

export function AppGatewayOverview({
	app,
	tools,
}: {
	app: App;
	tools: { enabled: number; total: number };
}) {
	return (
		<div className="grid min-w-0 gap-8">
			<GatewayClientGuides app={app} />
			<GatewayMemberships gatewayId={app.id} />
			<GatewayHealth app={app} />
			<AdvancedSection app={app} tools={tools} />
		</div>
	);
}
