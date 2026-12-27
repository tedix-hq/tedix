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
				<AlertTitle>Tedix has four roles, and they cannot be edited</AlertTitle>
				<AlertDescription>
					A role decides what a person can see and change. Choose each person's
					role on the Members tab.
				</AlertDescription>
			</Alert>

			<Card>
				<CardHeader className="grid-cols-1">
					<CardTitle className="flex items-center gap-2">
						<ShieldCheck aria-hidden className="size-5" />
						What each role can do
					</CardTitle>
					<CardDescription>
						These are the same in every organization. To give one person
						something extra, open them on the Members tab and add a permission.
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
						Access for connected apps and agents
					</CardTitle>
					<CardDescription>
						What an API key, a connected app or a tedi can do with each kind of
						access. Tedix checks it on every request. The name in grey is the
						one developers use.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<CapabilityScopeReference />
				</CardContent>
			</Card>

			<Text className="leading-relaxed" role="label" tone="secondary">
				No role lets a person manage your sign-in provider or run Tedix itself.
				That access cannot be given here.
			</Text>
		</div>
	);
}
