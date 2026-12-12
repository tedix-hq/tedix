import { Info } from "@phosphor-icons/react";
import { LoadingArea } from "@/components/loading-area";
import {
	type HumanConsentPreset,
	selectConsentPreset,
} from "@tedix/mcp-shared/auth/consent-scopes";
import { useDescope, useSession, useUser } from "@descope/react-sdk/flows";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Surface } from "@/components/kumo/surface";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Text } from "@/components/kumo/text";
import { createInboundConsentApi } from "@/lib/api";
import { TedixBrandLogo } from "@/shared/tedix-brand";
import { ConsentPermissionGroups } from "@/account/consent-permission-groups";
import {
	CONSENT_STEPS,
	ConsentOrganizationChips,
	ConsentPresets,
	ConsentProgress,
	ConsentReviewPermissions,
	ConsentSelectionSummary,
	PlatformAdministrationWarning,
	type ConsentStep,
} from "@/account/consent-controls";
import type { DescopeFlowNext } from "@/shared/descope-byos-contract";
import {
	type ConsentPermission,
	normalizeConsentPermissions,
} from "@/shared/consent-permissions";
import {
	advanceInboundConsentFlow,
	inboundConsentDecisionError,
} from "./inbound-consent-errors";
import {
	consentForm,
	defaultConsentOrganizationIds,
	firstConsentOrganizationIds,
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

/** A session JWT that will not expire during the request it authorizes. */
function inboundConsentSessionJwtUsable(
	jwt: string | null | undefined,
	nowMs = Date.now(),
): jwt is string {
	if (!jwt) return false;
	try {
		const payload = JSON.parse(
			atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")),
		) as { exp?: unknown };
		return (
			typeof payload.exp === "number" && payload.exp * 1000 > nowMs + 30_000
		);
	} catch {
		return false;
	}
}

function sessionTenantHint(jwt: string | null | undefined): string | undefined {
	if (!inboundConsentSessionJwtUsable(jwt)) return undefined;
	try {
		const payload = JSON.parse(
			atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")),
		) as { dct?: unknown };
		return typeof payload.dct === "string" ? payload.dct : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Consent API calls carry the browser's Descope session, so a browser with
 * no Tedix OS session can still list workspaces and stage the organization
 * choice. The page signs a fresh browser in before the flow starts, because a
 * sign-in inside the flow leaves no session until the flow ends. When the SDK
 * holds no usable token, one refresh reads it from the auth-host cookie.
 */
function useInboundConsentApi() {
	const descope = useDescope();
	const { sessionToken } = useSession();
	const [sessionTenant, setSessionTenant] = useState(() =>
		sessionTenantHint(sessionToken),
	);
	const sessionTokenRef = useRef(sessionToken);
	sessionTokenRef.current = sessionToken;
	const consentApi = useMemo(() => {
		let refreshing: Promise<string> | null = null;
		return createInboundConsentApi(async () => {
			if (inboundConsentSessionJwtUsable(sessionTokenRef.current)) {
				setSessionTenant(sessionTenantHint(sessionTokenRef.current));
				return sessionTokenRef.current;
			}
			refreshing ??= descope
				.refresh(undefined, false)
				.then((result) => {
					const jwt = result.ok ? result.data?.sessionJwt : undefined;
					if (!jwt) throw new Error("Consent sign-in unavailable");
					setSessionTenant(sessionTenantHint(jwt));
					return jwt;
				})
				.finally(() => {
					refreshing = null;
				});
			return refreshing;
		});
	}, [descope]);
	return { consentApi, sessionTenant };
}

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
	const [consentOptions, setConsentOptions] = useState<{
		supportedScopes: string[];
		existingScopes: string[];
		selectedTenantIds: string[];
		selectionRevoked?: true;
	} | null>(null);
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
	const stepIndex = CONSENT_STEPS.findIndex(({ id }) => id === step);
	const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
	const approvedPermissions = selectedConsentPermissions(
		offeredScopes,
		selectedScopes,
		platformEligible,
		platformAdministration,
	);
	const [scopePreset, setScopePreset] = useState<HumanConsentPreset>("minimal");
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
				setScopePreset(stepUp ? "custom" : "minimal");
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
						: selectConsentPreset(offered, "minimal"),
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
	const [organizations, setOrganizations] = useState<
		Array<{ id: string; name: string }>
	>([]);
	const [organizationsLoading, setOrganizationsLoading] = useState(true);
	const [organizationsError, setOrganizationsError] = useState(false);
	const [organizationsReload, setOrganizationsReload] = useState(0);
	const [selectedTenantIds, setSelectedTenantIds] = useState<string[]>([]);
	const [directoryReload, setDirectoryReload] = useState(0);
	const [workspaceDirectory, setWorkspaceDirectory] = useState<{
		eligibleTenants: Set<string> | null;
		error: boolean;
	} | null>(null);
	useEffect(() => {
		let active = true;
		setWorkspaceDirectory({
			eligibleTenants: null,
			error: false,
		});
		void consentApi
			.listMyWorkspaces({ limit: 100, offset: 0 })
			.then((result) => {
				if (!active) return;
				setWorkspaceDirectory({
					eligibleTenants: new Set(
						result.data
							.filter(
								(workspace) =>
									workspace.org.provisionComplete &&
									workspace.surfaces.some(
										(surface) =>
											surface.surface === "mcp" &&
											surface.provisioned &&
											Boolean(surface.canonicalUrl),
									),
							)
							.map((workspace) => workspace.org.descopeTenantId)
							.filter((id): id is string => Boolean(id)),
					),
					error: false,
				});
			})
			.catch(() => {
				if (active) {
					setWorkspaceDirectory({
						eligibleTenants: null,
						error: true,
					});
				}
			});
		return () => {
			active = false;
		};
	}, [consentApi, directoryReload]);
	const currentDirectory = workspaceDirectory;
	const eligibleTenants =
		currentDirectory?.eligibleTenants ?? new Set<string>();
	const directoryLoading =
		!currentDirectory?.eligibleTenants && !currentDirectory?.error;
	const directoryError = Boolean(currentDirectory?.error);
	const visibleOrganizations = organizations.filter((organization) =>
		eligibleTenants.has(organization.id),
	);
	const bulkOrganizationIds = firstConsentOrganizationIds(visibleOrganizations);
	const selectedOrganizations = visibleOrganizations.filter((organization) =>
		selectedTenantIds.includes(organization.id),
	);
	const searchTerm = organizationSearch.trim().toLowerCase();
	const matchingOrganizations = visibleOrganizations.filter((organization) =>
		organization.name.toLowerCase().includes(searchTerm),
	);
	const selectedOrganizationsValid = selectedTenantIds.every((id) =>
		visibleOrganizations.some((organization) => organization.id === id),
	);
	useEffect(() => {
		let active = true;
		setOrganizations([]);
		setSelectedTenantIds([]);
		if (!currentDirectory?.eligibleTenants || !consentOptions) {
			setOrganizationsLoading(false);
			setOrganizationsError(false);
			return;
		}
		const eligibleTenantIds = [...currentDirectory.eligibleTenants];
		if (eligibleTenantIds.length === 0) {
			setOrganizationsLoading(false);
			setOrganizationsError(false);
			return;
		}
		setOrganizationsLoading(true);
		setOrganizationsError(false);
		void (async () => {
			const tenants: Array<{ id: string; name: string }> = [];
			// Descope rejects myTenants requests containing more than ten IDs.
			for (let offset = 0; offset < eligibleTenantIds.length; offset += 10) {
				if (!active) return [];
				const result = await descope.myTenants(
					eligibleTenantIds.slice(offset, offset + 10),
				);
				if (!result.ok || !result.data) {
					throw new Error("Organization lookup unavailable");
				}
				tenants.push(...result.data.tenants);
			}
			return tenants;
		})()
			.then((tenants) => {
				if (!active) return;
				setOrganizations(tenants.map(({ id, name }) => ({ id, name })));
				setSelectedTenantIds(
					defaultConsentOrganizationIds(
						consentOptions,
						tenants,
						tenant ?? sessionTenant,
					),
				);
				setOrganizationsError(false);
				setOrganizationsLoading(false);
			})
			.catch(() => {
				if (active) {
					setOrganizations([]);
					setOrganizationsError(true);
					setOrganizationsLoading(false);
				}
			});
		return () => {
			active = false;
		};
	}, [
		descope,
		tenant,
		sessionTenant,
		organizationsReload,
		currentDirectory?.eligibleTenants,
		consentOptions,
	]);
	const [submitting, setSubmitting] = useState<"authorize" | "cancel" | null>(
		null,
	);
	const submissionStarted = useRef(false);
	const [completionDelayed, setCompletionDelayed] = useState(false);
	const [decisionError, setDecisionError] = useState<string | null>(null);
	const canAuthorize =
		Boolean(consentOptions) &&
		!optionsError &&
		!organizationsLoading &&
		!directoryLoading &&
		!organizationsError &&
		!directoryError &&
		approvedPermissions.length > 0 &&
		selectedTenantIds.length > 0 &&
		selectedTenantIds.length <= 10 &&
		JSON.stringify(selectedTenantIds).length <= 500 &&
		selectedOrganizationsValid;
	useEffect(() => {
		if (!submitting) return;
		const timeout = window.setTimeout(() => setCompletionDelayed(true), 15_000);
		return () => window.clearTimeout(timeout);
	}, [submitting]);
	useEffect(() => {
		headingRef.current?.focus();
	}, [step]);
	const continueFlow = async (
		kind: "authorize" | "cancel",
		interactionId: string,
	) => {
		if (submissionStarted.current) return;
		if (kind === "authorize" && !canAuthorize) return;
		submissionStarted.current = true;
		setSubmitting(kind);
		setDecisionError(null);
		let consentRevision: string | undefined;
		if (kind === "authorize") {
			if (!clientId || !resourceUrl) {
				setDecisionError(
					"This access request is incomplete. Return to the application and try again.",
				);
				submissionStarted.current = false;
				setSubmitting(null);
				return;
			}
			try {
				if (kind === "authorize") {
					const staged = await consentApi.stageMultiOrgMcpConsent({
						clientId,
						resourceUrl,
						selectedTenantIds,
						approvedScopes: approvedPermissions
							.filter(
								(scope) => !["openid", "offline_access"].includes(scope.name),
							)
							.map((scope) => scope.name),
					});
					consentRevision = staged.revision;
				}
			} catch (error) {
				setDecisionError(inboundConsentDecisionError(error));
				submissionStarted.current = false;
				setSubmitting(null);
				return;
			}
		}
		const flowError = await advanceInboundConsentFlow(
			state.next,
			interactionId,
			consentForm(
				state.context,
				approvedPermissions,
				selectedTenantIds,
				consentRevision,
			),
		);
		if (flowError) onFlowError(flowError);
		// The SDK owns the following screens and redirect. Keep the interaction
		// disabled until this screen unmounts; resolving next is not CLI completion.
	};

	return (
		<main className="consent-page">
			<Card className="w-full max-w-156">
				<CardHeader className="gap-2.5">
					<div className="flex items-center justify-between gap-3">
						<TedixBrandLogo />
						{clientId ? (
							<PopoverRoot>
								<PopoverTrigger
									render={
										<Button
											variant="ghost"
											size="icon"
											aria-label="Application details"
										/>
									}
								>
									<Info aria-hidden="true" />
								</PopoverTrigger>
								<PopoverContent align="end" className="grid w-80 gap-2 p-3">
									<PopoverTitle>Application details</PopoverTitle>
									<Text role="body" tone="secondary" className="break-all">
										Application ID: {clientId}
									</Text>
									{platformRole.status === "unavailable" ? (
										<>
											<Text role="body" tone="secondary">
												Your current account permissions could not be verified.
											</Text>
											<Button
												variant="outline"
												className="justify-self-start"
												onClick={() => setRoleReload((value) => value + 1)}
											>
												Retry permission check
											</Button>
										</>
									) : null}
								</PopoverContent>
							</PopoverRoot>
						) : null}
					</div>
					<ConsentProgress step={step} />
					<CardTitle
						ref={headingRef}
						tabIndex={-1}
						className="type-tedix-dialog"
					>
						{CONSENT_STEPS[stepIndex]?.title}
					</CardTitle>
					{clientHost ? (
						<Text role="body" className="wrap-anywhere">
							{clientHost} is requesting access.
						</Text>
					) : null}
					{user?.email ? (
						<Text role="body" tone="secondary" className="wrap-anywhere">
							Signed in as {user.email}
						</Text>
					) : null}
				</CardHeader>
				<CardContent className="grid grid-cols-1 gap-3">
					{decisionError ? (
						<Text role="body" tone="error">
							{decisionError}
						</Text>
					) : null}
					{submitting ? (
						<div role="status">
							<Text role="body" tone="secondary">
								{submitting === "cancel"
									? completionDelayed
										? "Cancellation is taking longer than expected. Return to the application that requested access to check the result."
										: "Completing cancellation. Return to the application that requested access to check the result."
									: completionDelayed
										? "Authorization is taking longer than expected. Return to the application that requested access to check the result before starting a new login. Your consent may already have been recorded."
										: "Completing your request. Wait for the application that requested access to confirm authorization."}
							</Text>
						</div>
					) : null}
					{step === "permissions" ? (
						<>
							{!consentOptions && !optionsError ? (
								<LoadingArea label="Loading permission choices" />
							) : null}
							{optionsError ? (
								<>
									<Text role="body" tone="error">
										Could not verify permission choices. Nothing has been
										approved.
									</Text>
									<Button
										variant="outline"
										onClick={() => setOptionsReload((count) => count + 1)}
									>
										Retry permission choices
									</Button>
								</>
							) : null}
							{selectableScopes.length > 0 ? (
								<div className="grid gap-2">
									<ConsentPresets
										options={["minimal", "read", "tasks", "all", "custom"]}
										value={scopePreset}
										disabled={Boolean(submitting)}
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
									disabled={Boolean(submitting)}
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
													consentOptions?.existingScopes.includes(
														scope.name,
													) === alreadyAllowed,
											);
											if (!permissions.length) return null;
											return (
												<section
													key={String(alreadyAllowed)}
													aria-label={
														alreadyAllowed
															? "Already allowed"
															: "New permissions"
													}
												>
													{consentOptions?.existingScopes.length ? (
														<Text as="h4" role="body" weight="semibold">
															{alreadyAllowed
																? "Already allowed"
																: "New permissions"}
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
							<div className="flex flex-wrap justify-end gap-2 border-kumo-line border-t pt-3">
								<Button
									variant="outline"
									disabled={Boolean(submitting)}
									loading={submitting === "cancel"}
									onClick={() =>
										void continueFlow(
											"cancel",
											INBOUND_CONSENT_CANCEL_INTERACTION,
										)
									}
								>
									Cancel
								</Button>
								<Button
									disabled={Boolean(submitting) || !consentOptions}
									onClick={() => setStep("organizations")}
								>
									Choose organizations
								</Button>
							</div>
						</>
					) : step === "organizations" ? (
						<>
							<Text role="label" tone="secondary">
								{selectedTenantIds.length} selected · Up to 10
							</Text>
							<ConsentOrganizationChips organizations={selectedOrganizations} />
							{visibleOrganizations.length > 0 ? (
								<Input
									type="search"
									aria-label="Search organizations"
									placeholder="Search organizations…"
									value={organizationSearch}
									onChange={(event) =>
										setOrganizationSearch(event.target.value)
									}
								/>
							) : null}
							{!searchTerm ? (
								<div className="flex flex-wrap gap-2">
									<Button
										variant="outline"
										disabled={
											bulkOrganizationIds.length === 0 ||
											JSON.stringify(bulkOrganizationIds).length > 500 ||
											Boolean(submitting)
										}
										onClick={() => setSelectedTenantIds(bulkOrganizationIds)}
									>
										{visibleOrganizations.length > 10
											? "Select first 10"
											: "Select all current"}
									</Button>
									<Button
										variant="ghost"
										disabled={
											selectedTenantIds.length === 0 || Boolean(submitting)
										}
										onClick={() => setSelectedTenantIds([])}
									>
										Clear selection
									</Button>
								</div>
							) : null}
							<Text role="body" tone="secondary">
								Organizations you join later are not included.
							</Text>
							{organizationsLoading || directoryLoading ? (
								<LoadingArea
									className="h-20"
									size="base"
									label="Loading your organizations"
								/>
							) : null}
							{organizationsError || directoryError ? (
								<Text role="body" tone="error">
									Could not load your organizations. Please try again.
								</Text>
							) : null}
							{organizationsError || directoryError ? (
								<Button
									variant="outline"
									onClick={() => {
										setOrganizationsReload((count) => count + 1);
										setDirectoryReload((count) => count + 1);
									}}
								>
									Retry
								</Button>
							) : null}
							{matchingOrganizations.length > 0 ? (
								<Surface className="grid max-h-80 gap-3 overflow-y-auto p-3">
									{matchingOrganizations.map((organization) => (
										<Checkbox
											key={organization.id}
											checked={selectedTenantIds.includes(organization.id)}
											disabled={
												Boolean(submitting) ||
												(!selectedTenantIds.includes(organization.id) &&
													selectedTenantIds.length >= 10)
											}
											onCheckedChange={(checked) =>
												setSelectedTenantIds((current) =>
													checked
														? current.includes(organization.id)
															? current
															: [...current, organization.id]
														: current.filter((id) => id !== organization.id),
												)
											}
											label={
												<span className="min-w-0 wrap-anywhere">
													{organization.name}
												</span>
											}
										/>
									))}
								</Surface>
							) : null}
							{visibleOrganizations.length > 0 &&
							matchingOrganizations.length === 0 ? (
								<Text role="body" tone="secondary">
									No organizations match your search.
								</Text>
							) : null}
							{!organizationsLoading &&
							!directoryLoading &&
							!organizationsError &&
							!directoryError &&
							visibleOrganizations.length === 0 ? (
								<Text role="body" tone="error">
									No eligible organizations were found for this account.
								</Text>
							) : null}
							<div className="flex flex-wrap justify-end gap-2 border-kumo-line border-t pt-3">
								<Button
									variant="outline"
									onClick={() => setStep("permissions")}
								>
									Back
								</Button>
								<Button
									disabled={
										selectedTenantIds.length === 0 ||
										!selectedOrganizationsValid ||
										selectedTenantIds.length > 10 ||
										JSON.stringify(selectedTenantIds).length > 500
									}
									onClick={() => setStep("review")}
								>
									Review access
								</Button>
							</div>
						</>
					) : (
						<>
							<Text role="body" tone="secondary">
								Authorizing gives this application the access shown below. You
								can manage it later in Connected applications.
							</Text>
							<Surface className="grid gap-1 p-3">
								<div className="flex items-center justify-between gap-2">
									<Text as="h3" role="body" weight="semibold">
										Organization access
									</Text>
									<Button
										variant="ghost"
										size="sm"
										aria-label="Edit organization access"
										disabled={Boolean(submitting)}
										onClick={() => setStep("organizations")}
									>
										Edit
									</Button>
								</div>
								<ConsentOrganizationChips
									organizations={selectedOrganizations}
								/>
							</Surface>
							<div className="flex items-center justify-between gap-2">
								<Text as="h3" role="body" weight="semibold">
									Permissions
								</Text>
								<Button
									variant="ghost"
									size="sm"
									aria-label="Edit permissions"
									disabled={Boolean(submitting)}
									onClick={() => {
										setPermissionsExpanded(true);
										setStep("permissions");
									}}
								>
									Edit
								</Button>
							</div>
							{approvedPermissions.length > 0 ? (
								<ConsentReviewPermissions permissions={approvedPermissions} />
							) : (
								<Text role="body" tone="error">
									Choose at least one permission to authorize this application.
								</Text>
							)}
							<div className="flex flex-wrap justify-end gap-2 border-kumo-line border-t pt-3">
								<Button
									variant="ghost"
									disabled={Boolean(submitting)}
									onClick={() => setStep("organizations")}
								>
									Back
								</Button>
								<Button
									variant="outline"
									disabled={Boolean(submitting)}
									loading={submitting === "cancel"}
									onClick={() =>
										void continueFlow(
											"cancel",
											INBOUND_CONSENT_CANCEL_INTERACTION,
										)
									}
								>
									{submitting === "cancel" ? "Cancelling…" : "Cancel"}
								</Button>
								<Button
									disabled={Boolean(submitting) || !canAuthorize}
									loading={submitting === "authorize"}
									onClick={() =>
										void continueFlow(
											"authorize",
											INBOUND_CONSENT_AUTHORIZE_INTERACTION,
										)
									}
								>
									{submitting === "authorize" ? "Authorizing…" : "Authorize"}
								</Button>
							</div>
						</>
					)}
				</CardContent>
			</Card>
		</main>
	);
}
