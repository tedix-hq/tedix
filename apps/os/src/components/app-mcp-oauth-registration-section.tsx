import { CheckCircle } from "@phosphor-icons/react";
import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import { Badge } from "@/components/kumo/badge";
import { PageSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { AppTabHeader } from "./app-detail-tab-shared";

export function McpOAuthRegistrationSection({
	mcpConfig,
}: {
	mcpConfig: AppMetadata["mcpConfig"];
}) {
	const resourceId = mcpConfig?.descopeResourceId;
	const expectedAudience = mcpConfig?.expectedAudience;

	return (
		<PageSection>
			<AppTabHeader
				title="OAuth registration"
				description="Registration status as an OAuth 2.0 resource server."
			/>
			<div className="space-y-4">
				<div className="flex items-center justify-between">
					<div className="grid min-w-0 gap-1">
						<Text as="p" role="body" weight="medium" className="m-0">
							Registration Status
						</Text>
						<Text as="p" role="label" tone="secondary" className="m-0">
							{resourceId
								? "OAuth 2.0 authorization is set up for this MCP server."
								: "OAuth 2.0 authorization is not yet set up for this MCP server. It is required for authenticated mode."}
						</Text>
					</div>
					<Badge variant={resourceId ? "primary" : "error"} className="gap-1">
						{resourceId ? (
							<>
								<CheckCircle size={12} aria-hidden />
								Registered
							</>
						) : (
							"Not Registered"
						)}
					</Badge>
				</div>

				{resourceId && (
					<div className="rounded-md bg-kumo-fill p-3">
						<Text as="p" role="label" tone="secondary" className="m-0">
							Resource ID
						</Text>
						<Text
							as="code"
							role="label"
							tone="mono"
							className="mt-0.5 block rounded bg-kumo-tint px-2 py-1"
						>
							{resourceId}
						</Text>
					</div>
				)}

				{resourceId && expectedAudience && (
					<div className="rounded-md bg-kumo-fill p-3">
						<Text as="p" role="label" tone="secondary" className="m-0">
							Expected Audience
						</Text>
						<Text
							as="code"
							role="label"
							tone="mono"
							className="mt-0.5 block rounded bg-kumo-tint px-2 py-1"
						>
							{expectedAudience}
						</Text>
					</div>
				)}
			</div>
		</PageSection>
	);
}
