import type { Dispatch, SetStateAction } from "react";
import {
	type HumanConsentPreset,
	INFERENCE_CONSENT_SCOPE,
	selectConsentPreset,
} from "@tedix/mcp-shared/auth/consent-scopes";
import { LoadingArea } from "@/components/loading-area";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Checkbox } from "@/components/kumo/checkbox";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ConsentPermissionGroups } from "@/account/consent-permission-groups";
import {
	ConsentPresets,
	ConsentSelectionSummary,
	PlatformAdministrationWarning,
} from "@/account/consent-controls";
import type { ConsentPermission } from "@/shared/consent-permissions";
import { consentPresetOptions } from "./inbound-consent-scopes";

export type ConsentOptions = {
	supportedScopes: string[];
	existingScopes: string[];
	selectedTenantIds: string[];
	selectionRevoked?: true;
};

/** One permission is being approved, so there is no access level to choose. */
function InferenceConsentScopes({
	scopes,
	selectedScopes,
	setSelectedScopes,
	submitting,
}: {
	scopes: ConsentPermission[];
	selectedScopes: string[];
	setSelectedScopes: Dispatch<SetStateAction<string[]>>;
	submitting: boolean;
}) {
	return (
		<Surface className="grid gap-3 p-3">
			<div className="grid gap-1">
				<Text as="h2" role="body" weight="semibold">
					{
						scopes.find(({ name }) => name === INFERENCE_CONSENT_SCOPE)
							?.description
					}
				</Text>
				<Text role="body" tone="secondary">
					This application can send requests to AI models as you. This approval
					gives no access to your organization&apos;s work, files or connected
					apps.
				</Text>
			</div>
			{scopes
				.filter(({ name }) => name !== INFERENCE_CONSENT_SCOPE)
				.map(({ name, description }) => (
					<Checkbox
						key={name}
						label={description}
						checked={selectedScopes.includes(name)}
						disabled={submitting}
						onCheckedChange={(checked) =>
							setSelectedScopes((selected) => [
								...selected.filter((candidate) => candidate !== name),
								...(checked ? [name] : []),
							])
						}
					/>
				))}
		</Surface>
	);
}

export function ConsentScopeGroups({
	consentOptions,
	inferenceRequest,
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
	inferenceRequest: boolean;
	optionsError: boolean;
	onRetryOptions: () => void;
	selectableScopes: ConsentPermission[];
	selectedScopes: string[];
	setSelectedScopes: Dispatch<SetStateAction<string[]>>;
	scopePreset: HumanConsentPreset | null;
	setScopePreset: (preset: HumanConsentPreset) => void;
	permissionsExpanded: boolean;
	setPermissionsExpanded: (expanded: boolean) => void;
	canSelectPlatformAdministration: boolean;
	platformAdministration: boolean;
	setPlatformAdministration: (checked: boolean) => void;
	submitting: boolean;
}) {
	if (inferenceRequest)
		return (
			<InferenceConsentScopes
				scopes={selectableScopes}
				selectedScopes={selectedScopes}
				setSelectedScopes={setSelectedScopes}
				submitting={submitting}
			/>
		);
	const presetOptions = consentPresetOptions(selectableScopes);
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
					{presetOptions.includes("minimal") ||
					consentOptions?.existingScopes.length ? null : (
						<Text role="body">
							This application needs more than signing you in. Choose what it
							may do.
						</Text>
					)}
					<ConsentPresets
						options={presetOptions}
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
