import type { Dispatch, SetStateAction } from "react";
import {
	type HumanConsentPreset,
	selectConsentPreset,
} from "@tedix/mcp-shared/auth/consent-scopes";
import { LoadingArea } from "@/components/loading-area";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { ConsentPermissionGroups } from "@/account/consent-permission-groups";
import {
	ConsentPresets,
	ConsentSelectionSummary,
	PlatformAdministrationWarning,
} from "@/account/consent-controls";
import type { ConsentPermission } from "@/shared/consent-permissions";

export type ConsentOptions = {
	supportedScopes: string[];
	existingScopes: string[];
	selectedTenantIds: string[];
	selectionRevoked?: true;
};

export function ConsentScopeGroups({
	consentOptions,
	optionsError,
	onRetryOptions,
	selectableScopes,
	selectedScopes,
	setSelectedScopes,
	scopePreset,
	setScopePreset,
	permissionsExpanded,
	setPermissionsExpanded,
	canSelectPlatformAdministration,
	platformAdministration,
	setPlatformAdministration,
	submitting,
}: {
	consentOptions: ConsentOptions | null;
	optionsError: boolean;
	onRetryOptions: () => void;
	selectableScopes: ConsentPermission[];
	selectedScopes: string[];
	setSelectedScopes: Dispatch<SetStateAction<string[]>>;
	scopePreset: HumanConsentPreset;
	setScopePreset: (preset: HumanConsentPreset) => void;
	permissionsExpanded: boolean;
	setPermissionsExpanded: (expanded: boolean) => void;
	canSelectPlatformAdministration: boolean;
	platformAdministration: boolean;
	setPlatformAdministration: (checked: boolean) => void;
	submitting: boolean;
}) {
	return (
		<>
			{!consentOptions && !optionsError ? (
				<LoadingArea label="Loading permission choices" />
			) : null}
			{optionsError ? (
				<>
					<Text role="body" tone="error">
						Could not verify permission choices. Nothing has been approved.
					</Text>
					<Button variant="outline" onClick={onRetryOptions}>
						Retry permission choices
					</Button>
				</>
			) : null}
			{selectableScopes.length > 0 ? (
				<div className="grid gap-2">
					<ConsentPresets
						options={["minimal", "read", "tasks", "all", "custom"]}
						value={scopePreset}
						disabled={submitting}
						onChange={(preset) => {
							setScopePreset(preset);
							setPermissionsExpanded(preset === "custom");
							if (preset !== "custom")
								setSelectedScopes(
									selectConsentPreset(selectableScopes, preset),
								);
						}}
					/>
					<ConsentSelectionSummary
						selected={selectableScopes.filter(({ name }) =>
							selectedScopes.includes(name),
						)}
						total={selectableScopes.length}
					/>
				</div>
			) : null}
			{canSelectPlatformAdministration ? (
				<PlatformAdministrationWarning
					checked={platformAdministration}
					disabled={submitting}
					onChange={setPlatformAdministration}
				/>
			) : null}
			{selectableScopes.length > 0 ? (
				<Collapsible
					open={permissionsExpanded}
					onOpenChange={setPermissionsExpanded}
				>
					<CollapsibleDefaultTrigger className="w-full">
						Individual permissions
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent className="[&>div]:grid [&>div]:gap-2">
						{[false, true].map((alreadyAllowed) => {
							const permissions = selectableScopes.filter(
								(scope) =>
									consentOptions?.existingScopes.includes(scope.name) ===
									alreadyAllowed,
							);
							if (!permissions.length) return null;
							return (
								<section
									key={String(alreadyAllowed)}
									aria-label={
										alreadyAllowed ? "Already allowed" : "New permissions"
									}
								>
									{consentOptions?.existingScopes.length ? (
										<Text as="h4" role="body" weight="semibold">
											{alreadyAllowed ? "Already allowed" : "New permissions"}
										</Text>
									) : null}
									<ConsentPermissionGroups
										permissions={permissions}
										expandHighRisk={false}
										selectedScopes={selectedScopes}
										onSelectionChange={(scopes) => {
											setScopePreset("custom");
											setSelectedScopes((selected) => [
												...selected.filter(
													(name) =>
														!permissions.some(
															(permission) => permission.name === name,
														),
												),
												...scopes,
											]);
										}}
									/>
								</section>
							);
						})}
						<Button
							variant="ghost"
							className="justify-self-start"
							disabled={selectedScopes.length === 0}
							onClick={() => {
								setScopePreset("custom");
								setSelectedScopes([]);
							}}
						>
							Clear organization permissions
						</Button>
					</CollapsibleDefaultContent>
				</Collapsible>
			) : null}
		</>
	);
}
