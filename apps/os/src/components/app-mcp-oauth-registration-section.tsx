import { CheckCircle } from "@phosphor-icons/react";
import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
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
				title="Sign-in registration"
				description="People can sign in to this app only after it is registered for sign-in (OAuth 2.0)."
			/>
			<div className="space-y-4">
				<div className="flex items-center justify-between">
					<div className="grid min-w-0 gap-1">
						<Text as="p" role="body" weight="medium" className="m-0">
							Status
						</Text>
						<Text as="p" role="label" tone="secondary" className="m-0">
							{resourceId
								? "This app is registered. People can sign in to use its tools."
								: "This app is not registered yet, so tools that require sign-in cannot be used."}
						</Text>
					</div>
					<Badge variant={resourceId ? "primary" : "error"} className="gap-1">
						{resourceId ? (
							<>
								<CheckCircle size={12} aria-hidden />
								Registered
							</>
						) : (
							"Not registered"
						)}
					</Badge>
				</div>

				{resourceId && (
					<Collapsible>
						<CollapsibleDefaultTrigger>
							Advanced: registration details
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<div className="grid gap-3 pt-2">
								<div>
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
								{expectedAudience && (
									<div>
										<Text as="p" role="label" tone="secondary" className="m-0">
											Expected audience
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
						</CollapsibleDefaultContent>
					</Collapsible>
				)}
			</div>
		</PageSection>
	);
}
