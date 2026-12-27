import { LockSimple, ShieldCheck } from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { PageSection } from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { AppTabHeader } from "./app-detail-tab-shared";
import type { AuthMode, McpOAuthSectionForm } from "./app-mcp-oauth-form";

const AUTH_MODE_ITEMS: Array<{ label: string; value: AuthMode }> = [
	{ label: "Open to anyone", value: "public" },
	{ label: "Sign-in required", value: "authenticated" },
	{ label: "Set for each tool", value: "hybrid" },
	{ label: "Checked by the connected service", value: "proxy-target" },
];

const AUTH_MODE_DETAILS: Record<
	AuthMode,
	{ badge: string; description: string }
> = {
	public: {
		badge: "Open to anyone",
		description:
			"Anyone with the address can use the tools without signing in.",
	},
	authenticated: {
		badge: "Sign-in required",
		description: "People must sign in before they can use any tool.",
	},
	hybrid: {
		badge: "Set for each tool",
		description: "You choose below which tools require sign-in.",
	},
	"proxy-target": {
		badge: "Checked by the connected service",
		description:
			"The service this app connects to checks who is signed in. Tedix does not.",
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
				title="Who can use the tools"
				description="Choose whether people must sign in before another AI tool can use this app's tools."
			/>
			<div className="space-y-4">
				<KumoSelect<AuthMode>
					label="Sign-in"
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
