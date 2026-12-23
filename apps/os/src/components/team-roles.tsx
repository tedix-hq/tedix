import { Key, LockKey, ShieldCheck } from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Text } from "@/components/kumo/text";
import {
	CapabilityScopeReference,
	RolePermissionsMatrix,
} from "@/components/team-role-permissions";

/** Read-only reference. Role assignment belongs on the Members tab. */
export function TeamRolesPanel() {
	return (
		<div className="grid gap-8">
			<Alert>
				<LockKey aria-hidden />
				<AlertTitle>Roles are fixed security boundaries</AlertTitle>
				<AlertDescription>
					Tedix exposes four organization roles so authorization stays
					consistent across the product and identity provider. Assign a role to
					each person on the Members tab.
				</AlertDescription>
			</Alert>

			<Card>
				<CardHeader className="grid-cols-1">
					<CardTitle className="flex items-center gap-2">
						<ShieldCheck aria-hidden className="size-5" />
						Organization roles
					</CardTitle>
					<CardDescription>
						Capabilities come from the canonical Tedix role contract. They are
						not customized per organization.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<RolePermissionsMatrix />
				</CardContent>
			</Card>

			<Card>
				<CardHeader className="grid-cols-1">
					<CardTitle className="flex items-center gap-2">
						<Key aria-hidden className="size-5" />
						MCP capability scopes
					</CardTitle>
					<CardDescription>
						What each scope permits when it is granted to an API key, an OAuth
						client, or a tedi. Enforced on every MCP request.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<CapabilityScopeReference />
				</CardContent>
			</Card>

			<Text className="leading-relaxed" role="label" tone="secondary">
				Organization roles don’t grant permission to manage the organization
				with the identity provider or to administer the Tedix platform. You
				can’t grant those permissions here.
			</Text>
		</div>
	);
}
