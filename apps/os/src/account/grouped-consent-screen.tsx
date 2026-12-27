import type { HumanConsentPreset } from "@tedix/mcp-shared/auth/consent-scopes";
import { useDescope, useUser } from "@descope/react-sdk/flows";
import { useEffect, useMemo, useRef, useState } from "react";
import { Card, CardContent } from "@/components/kumo/card";
import type { ConsentStep } from "@/account/consent-controls";
import {
	ConsentDecisionStatus,
	ConsentOrganizationsStep,
	ConsentPermissionsActions,
	ConsentReviewStep,
	useConsentDecision,
} from "@/account/consent-actions";
import { ConsentRequestSummary } from "@/account/consent-request-summary";
import {
	type ConsentOptions,
	ConsentScopeGroups,
} from "@/account/consent-scope-groups";
import {
	useConsentOrganizations,
	useInboundConsentApi,
} from "@/account/consent-session";
import type { DescopeFlowNext } from "@/shared/descope-byos-contract";
import {
	type ConsentPermission,
	normalizeConsentPermissions,
} from "@/shared/consent-permissions";
import {
	canApproveConsentScopes,
	consentOrganizationLimit,
	consentPresetOptions,
	defaultConsentScopeNames,
	isInferenceConsentRequest,
	offeredConsentScopeNames,
	selectedConsentPermissions,
} from "./inbound-consent-scopes";

export const INBOUND_CONSENT_AUTHORIZE_INTERACTION = "_Z6xPaS9jy";
const INBOUND_CONSENT_CANCEL_INTERACTION = "6N3cb_5t3T";

export type ConsentScreenState = {
	kind: "consent";
	context: Record<string, unknown>;
	next: DescopeFlowNext;
	scopes: ConsentPermission[];
};

export function GroupedConsentScreen({
	state,
	tenant,
	clientId,
	resourceUrl,
	onFlowError,
}: {
	state: ConsentScreenState;
	tenant?: string;
	clientId: string | null;
	resourceUrl: string | null;
	onFlowError: (error: unknown) => void;
}) {
	const descope = useDescope();
	const { user } = useUser();
	const { consentApi, sessionTenant } = useInboundConsentApi();
	const [consentOptions, setConsentOptions] = useState<ConsentOptions | null>(
		null,
	);
	const [optionsError, setOptionsError] = useState(false);
	const [optionsReload, setOptionsReload] = useState(0);
	// Descope checks consented scopes against this specific OAuth request.
	const requestedScopeNames = useMemo(
		() => state.scopes.map((scope) => scope.name),
		[state.scopes],
	);
	const offeredScopes = useMemo(
		() =>
			normalizeConsentPermissions(
				consentOptions
					? offeredConsentScopeNames(
							consentOptions.supportedScopes,
							requestedScopeNames,
						)
					: [],
			),
		[consentOptions, requestedScopeNames],
	);
	const supportedScopes = consentOptions?.supportedScopes ?? [];
	const inferenceRequest = isInferenceConsentRequest(
		supportedScopes,
		requestedScopeNames,
	);
	const organizationLimit = consentOrganizationLimit(supportedScopes);
	const selectableScopes = offeredScopes.filter(
		(scope) => scope.name !== "platform:admin",
	);
	const resourceOffersPlatformAdministration = offeredScopes.some(
		(scope) => scope.name === "platform:admin",
	);
	const consentEmail = user?.email?.trim().toLowerCase() ?? "";
	const [platformRole, setPlatformRole] = useState<{
		email: string;
		status: "checking" | "eligible" | "ineligible" | "unavailable";
	}>({ email: "", status: "checking" });
	const platformEligible =
		platformRole.email === consentEmail && platformRole.status === "eligible";
	const [roleReload, setRoleReload] = useState(0);
	const [platformAdministration, setPlatformAdministration] = useState(false);
	const canSelectPlatformAdministration =
		platformEligible && resourceOffersPlatformAdministration;
	const clientUrl = clientId ? URL.parse(clientId) : null;
	const clientHost = clientUrl?.protocol === "https:" ? clientUrl.host : null;
	useEffect(() => {
		let active = true;
		setPlatformAdministration(false);
		setPlatformRole({ email: consentEmail, status: "checking" });
		void descope.me().then(
			(result) => {
				if (!active) return;
				const matches =
					Boolean(consentEmail) &&
					result.data?.email?.trim().toLowerCase() === consentEmail;
				setPlatformRole({
					email: consentEmail,
					status:
						!result.ok || !matches
							? "unavailable"
							: result.data?.roleNames?.includes("platform-admin")
								? "eligible"
								: "ineligible",
				});
			},
			() => {
				if (active)
					setPlatformRole({ email: consentEmail, status: "unavailable" });
			},
		);
		return () => {
			active = false;
		};
	}, [consentEmail, descope, roleReload]);
	const [step, setStep] = useState<ConsentStep>("permissions");
	const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
	const approvedPermissions = selectedConsentPermissions(
		offeredScopes,
		selectedScopes,
		platformEligible,
		platformAdministration,
	);
	const [scopePreset, setScopePreset] = useState<HumanConsentPreset | null>(
		null,
	);
	const [permissionsExpanded, setPermissionsExpanded] = useState(false);
	const [organizationSearch, setOrganizationSearch] = useState("");
	const headingRef = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		let active = true;
		setConsentOptions(null);
		setOptionsError(false);
		setPlatformAdministration(false);
		if (!clientId || !resourceUrl) {
			setOptionsError(true);
			return;
		}
		void consentApi
			.getMcpConsentOptions({ clientId, resourceUrl })
			.then((options) => {
				if (!active) return;
				setConsentOptions(options);
				const offered = normalizeConsentPermissions(
					offeredConsentScopeNames(
						options.supportedScopes,
						requestedScopeNames,
					),
				).filter((scope) => scope.name !== "platform:admin");
				const stepUp = options.existingScopes.length > 0;
				setScopePreset(
					stepUp
						? "custom"
						: consentPresetOptions(offered).includes("minimal")
							? "minimal"
							: null,
				);
				setPermissionsExpanded(stepUp);
				setSelectedScopes(
					stepUp
						? offered
								.filter(
									(scope) =>
										options.existingScopes.includes(scope.name) ||
										state.scopes.some(
											(requested) => requested.name === scope.name,
										),
								)
								.map((scope) => scope.name)
						: defaultConsentScopeNames(
								offered,
								options.supportedScopes,
								requestedScopeNames,
							),
				);
			})
			.catch(() => {
				if (active) setOptionsError(true);
			});
		return () => {
			active = false;
		};
	}, [
		consentApi,
		clientId,
		resourceUrl,
		state.scopes,
		requestedScopeNames,
		optionsReload,
	]);
	const {
		selectedTenantIds,
		setSelectedTenantIds,
		visibleOrganizations,
		bulkOrganizationIds,
		selectedOrganizations,
		selectedOrganizationsValid,
		organizationsLoading,
		organizationsError,
		directoryLoading,
		directoryError,
		retryOrganizations,
	} = useConsentOrganizations({
		consentApi,
		consentOptions,
		tenant,
		sessionTenant,
	});
	const permissionsChosen = canApproveConsentScopes(
		approvedPermissions.map((permission) => permission.name),
	);
	const canAuthorize =
		Boolean(consentOptions) &&
		!optionsError &&
		!organizationsLoading &&
		!directoryLoading &&
		!organizationsError &&
		!directoryError &&
		permissionsChosen &&
		selectedTenantIds.length > 0 &&
		selectedTenantIds.length <= organizationLimit &&
		JSON.stringify(selectedTenantIds).length <= 500 &&
		selectedOrganizationsValid;
	useEffect(() => {
		headingRef.current?.focus();
	}, [step]);
	const decision = useConsentDecision({
		next: state.next,
		context: state.context,
		clientId,
		resourceUrl,
		consentApi,
		canAuthorize,
		approvedPermissions,
		selectedTenantIds,
		onFlowError,
	});
	const { submitting } = decision;
	const cancel = () =>
		void decision.continueFlow("cancel", INBOUND_CONSENT_CANCEL_INTERACTION);
	const authorize = () =>
		void decision.continueFlow(
			"authorize",
			INBOUND_CONSENT_AUTHORIZE_INTERACTION,
		);

	return (
		<main className="consent-page">
			<Card className="w-full max-w-156">
				<ConsentRequestSummary
					clientId={clientId}
					clientHost={clientHost}
					userEmail={user?.email}
					step={step}
					headingRef={headingRef}
					platformRoleUnavailable={platformRole.status === "unavailable"}
					onRetryRoleCheck={() => setRoleReload((value) => value + 1)}
				/>
				<CardContent className="grid grid-cols-1 gap-3">
					<ConsentDecisionStatus
						decisionError={decision.decisionError}
						submitting={submitting}
						completionDelayed={decision.completionDelayed}
					/>
					{step === "permissions" ? (
						<>
							<ConsentScopeGroups
								consentOptions={consentOptions}
								inferenceRequest={inferenceRequest}
								optionsError={optionsError}
								onRetryOptions={() => setOptionsReload((count) => count + 1)}
								selectableScopes={selectableScopes}
								selectedScopes={selectedScopes}
								setSelectedScopes={setSelectedScopes}
								scopePreset={scopePreset}
								setScopePreset={setScopePreset}
								permissionsExpanded={permissionsExpanded}
								setPermissionsExpanded={setPermissionsExpanded}
								canSelectPlatformAdministration={
									canSelectPlatformAdministration
								}
								platformAdministration={platformAdministration}
								setPlatformAdministration={setPlatformAdministration}
								submitting={Boolean(submitting)}
							/>
							<ConsentPermissionsActions
								submitting={submitting}
								consentOptionsLoaded={Boolean(consentOptions)}
								permissionsChosen={permissionsChosen}
								singleOrganization={organizationLimit === 1}
								onCancel={cancel}
								onChooseOrganizations={() => setStep("organizations")}
							/>
						</>
					) : step === "organizations" ? (
						<ConsentOrganizationsStep
							organizationLimit={organizationLimit}
							selectedTenantIds={selectedTenantIds}
							setSelectedTenantIds={setSelectedTenantIds}
							selectedOrganizations={selectedOrganizations}
							selectedOrganizationsValid={selectedOrganizationsValid}
							visibleOrganizations={visibleOrganizations}
							bulkOrganizationIds={bulkOrganizationIds}
							organizationSearch={organizationSearch}
							setOrganizationSearch={setOrganizationSearch}
							organizationsLoading={organizationsLoading}
							directoryLoading={directoryLoading}
							organizationsError={organizationsError}
							directoryError={directoryError}
							submitting={submitting}
							onRetry={retryOrganizations}
							onBack={() => setStep("permissions")}
							onReview={() => setStep("review")}
						/>
					) : (
						<ConsentReviewStep
							selectedOrganizations={selectedOrganizations}
							approvedPermissions={approvedPermissions}
							submitting={submitting}
							canAuthorize={canAuthorize}
							onEditOrganizations={() => setStep("organizations")}
							onEditPermissions={() => {
								setPermissionsExpanded(true);
								setStep("permissions");
							}}
							onCancel={cancel}
							onAuthorize={authorize}
						/>
					)}
				</CardContent>
			</Card>
		</main>
	);
}
