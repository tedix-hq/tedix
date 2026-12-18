import { LockSimple, ShieldCheck } from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { PageSection } from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { AppTabHeader } from "./app-detail-tab-shared";
import type { AuthMode, McpOAuthSectionForm } from "./app-mcp-oauth-form";

const AUTH_MODE_ITEMS: Array<{ label: string; value: AuthMode }> = [
	{ label: "Public", value: "public" },
	{ label: "Authenticated", value: "authenticated" },
	{ label: "Hybrid per-tool auth", value: "hybrid" },
	{ label: "Proxy target auth", value: "proxy-target" },
];

const AUTH_MODE_DETAILS: Record<
	AuthMode,
	{ badge: string; description: string }
> = {
	public: {
		badge: "Public",
		description: "Tools are publicly accessible without authentication.",
	},
	authenticated: {
		badge: "Authenticated",
		description: "Every tool requires an OAuth token.",
	},
	hybrid: {
		badge: "Hybrid",
		description: "Authentication requirements are configured per tool.",
	},
	"proxy-target": {
		badge: "Proxy target",
		description: "Authentication is delegated to the upstream proxy target.",
	},
};

export function McpAuthModeSection({
	form,
	authMode,
	usesOAuth,
	canManage,
}: {
	form: McpOAuthSectionForm;
	authMode: AuthMode;
	usesOAuth: boolean;
	canManage: boolean;
}) {
	const { badge, description } = AUTH_MODE_DETAILS[authMode];

	return (
		<PageSection>
			<AppTabHeader
				title="MCP authentication mode"
				description="Control whether your MCP server requires OAuth authentication for tool access."
			/>
			<div className="space-y-4">
				<KumoSelect<AuthMode>
					label="Authentication mode"
					description={description}
					className="w-full"
					disabled={!canManage}
					items={AUTH_MODE_ITEMS}
					onValueChange={(value) => {
						if (value !== null) form.setFieldValue("authMode", value);
					}}
					value={authMode}
				/>

				<div className="flex items-center gap-2">
					<Badge
						variant={usesOAuth ? "success" : "secondary"}
						className="gap-1"
					>
						{usesOAuth ? (
							<LockSimple size={12} aria-hidden />
						) : (
							<ShieldCheck size={12} aria-hidden />
						)}
						{badge}
					</Badge>
				</div>
			</div>
		</PageSection>
	);
}
