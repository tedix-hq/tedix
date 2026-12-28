import { CAPABILITY_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import {
	type HumanConsentPreset,
	selectConsentPreset,
} from "@tedix/mcp-shared/auth/consent-scopes";
import {
	ConsentPresets,
	ConsentSelectionSummary,
	PlatformAdministrationWarning,
} from "@/account/consent-controls";
import { ConsentPermissionGroups } from "@/account/consent-permission-groups";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { normalizeConsentPermissions } from "@/shared/consent-permissions";

export const CLI_LOGIN_SELECTABLE_SCOPES = [
	...CAPABILITY_SCOPES,
	"connections.read",
	"connections.execute",
	"connections.admin",
	"platform:admin",
] as const;
const permissions = normalizeConsentPermissions(CLI_LOGIN_SELECTABLE_SCOPES);
const organizationPermissions = permissions.filter(
	({ name }) => name !== "platform:admin",
);

export function cliLoginSelectedPermissions(scopes: readonly string[]) {
	return permissions.filter(({ name }) => scopes.includes(name));
}

/** What starts selected; platform administration never does. */
export function defaultCliLoginScopes(
	preset: "read" | "tasks" = "read",
): string[] {
	return selectConsentPreset(organizationPermissions, preset);
}

export function CliLoginPermissions({
	canSelectPlatformAdministration,
	value,
	onChange,
	preset,
	onPresetChange,
	disabled,
}: {
	canSelectPlatformAdministration: boolean;
	value: readonly string[];
	onChange: (scopes: string[]) => void;
	preset: HumanConsentPreset;
	onPresetChange: (preset: HumanConsentPreset) => void;
	disabled?: boolean;
}) {
	const platformAdministration = value.includes("platform:admin");

	function updateOrganizationScopes(scopes: string[]) {
		onChange(platformAdministration ? [...scopes, "platform:admin"] : scopes);
	}

	return (
		<div className="grid gap-3">
			<ConsentPresets
				options={["read", "tasks", "all", "custom"]}
				value={preset}
				disabled={disabled}
				onChange={(next) => {
					onPresetChange(next);
					if (next !== "custom")
						updateOrganizationScopes(
							selectConsentPreset(organizationPermissions, next),
						);
				}}
			/>
			<ConsentSelectionSummary
				selected={organizationPermissions.filter(({ name }) =>
					value.includes(name),
				)}
				total={organizationPermissions.length}
			/>
			{canSelectPlatformAdministration ? (
				<PlatformAdministrationWarning
					checked={platformAdministration}
					disabled={disabled}
					onChange={(checked) =>
						onChange(
							permissions
								.filter(({ name }) =>
									name === "platform:admin" ? checked : value.includes(name),
								)
								.map(({ name }) => name),
						)
					}
				/>
			) : null}
			{preset === "custom" ? (
				<ConsentPermissionGroups
					permissions={organizationPermissions}
					expandHighRisk={false}
					selectedScopes={value}
					onSelectionChange={(scopes) => {
						onPresetChange("custom");
						updateOrganizationScopes(scopes);
					}}
				/>
			) : (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Individual permissions
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<ConsentPermissionGroups
							permissions={organizationPermissions.filter(({ name }) =>
								value.includes(name),
							)}
						/>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			{preset === "custom" ? (
				<Button
					type="button"
					variant="ghost"
					className="justify-self-start"
					disabled={
						disabled || value.every((scope) => scope === "platform:admin")
					}
					onClick={() => updateOrganizationScopes([])}
				>
					Clear organization permissions
				</Button>
			) : null}
			{value.length === 0 ? (
				<Text role="body" tone="error">
					Select at least one permission to continue.
				</Text>
			) : null}
		</div>
	);
}
