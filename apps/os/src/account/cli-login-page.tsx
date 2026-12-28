import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { HumanConsentPreset } from "@tedix/mcp-shared/auth/consent-scopes";
import {
	ConsentOrganizationChips,
	ConsentFooter,
	ConsentReviewPermissions,
	consentPresetName,
	type ConsentStep,
} from "@/account/consent-controls";
import {
	type CliLoginHandoff,
	cliLoginOrganizationHandoff,
	readCliLoginRequest,
	resolveCliLoginBatchHandoff,
	resolveRequestedCliLoginHandoff,
} from "@/account/cli-login-handoff";
import { CliLoginOrganizationList } from "@/account/cli-login-organization-list";
import {
	CliLoginPermissions,
	cliLoginSelectedPermissions,
	defaultCliLoginScopes,
} from "@/account/cli-login-permissions";
import {
	CliLoginUnavailablePermissions,
	useCliLoginConnectionOffers,
} from "@/account/cli-login-unavailable-permissions";
import {
	CliLoginMissingRequest,
	CliLoginOnboardingFailed,
	CliLoginPreparing,
} from "@/account/cli-login-status";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Input } from "@/components/kumo/input";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { OrganizationOnboardingForm } from "@/account/organization-onboarding-form";
import { cliWorkspacesDirectoryQueryOptions } from "@/account/query-options";
import { computer } from "@/lib/this-computer";
import { osApi } from "@/lib/api";
import { useOsOnboardingState } from "@/account/use-os-onboarding-state";
import { useOsIdentity } from "@/lib/use-os-identity";
import { ConsentRequestSummary } from "@/account/consent-request-summary";
import { IDENTITY_JOURNEY_COPY } from "@/shared/identity-journey-copy";
import { buildBrokerStartPath } from "@/shared/session-status";

/**
 * `os.tedix.dev/cli/login` — the standalone "authorize the CLI" page that
 * finishes a `tedix login`. It renders OUTSIDE the OS shell (no nav/chrome): a
 * `tedix login` is a focused, one-purpose auth handshake, the way GitHub
 * and Vercel render CLI/device authorization on a dedicated page rather than
 * inside the product app.
 *
 * The CLI opens this behind Descope auth (the SPA's session boundary handles
 * sign-in) with `?port=<loopback>&state=<uuid>`, the operator picks one of their
 * organizations, and we hand the choice back to the CLI's local callback at
 * `127.0.0.1:<port>/workspace`. The gateway URL itself is resolved CLI-side from
 * the slug via the public `cli-workspace` endpoint, so this page only needs to
 * return a validated slug.
 */
export function CliLoginPage() {
	const identity = useOsIdentity();
	const request = useMemo(
		() => readCliLoginRequest(window.location.search),
		[],
	);
	const { port, state, requestedOrganization } = request;
	const logoutHref = useMemo(
		() =>
			buildBrokerStartPath("/cli/session-broker", {
				operation: "logout",
				redirectTo: `${window.location.pathname}${window.location.search}`,
			}),
		[],
	);

	const [redirectingSlug, setRedirectingSlug] = useState<string | null>(null);
	const [step, setStep] = useState<ConsentStep>("permissions");
	const [preset, setPreset] = useState<HumanConsentPreset>(
		request.runTasks ? "tasks" : "read",
	);
	const headingRef = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		headingRef.current?.focus();
	}, [step]);
	const [selectedScopes, setScopes] = useState(() =>
		defaultCliLoginScopes(request.runTasks ? "tasks" : "read"),
	);
	const [selectedSlugs, setSelectedSlugs] = useState<string[]>([]);
	const [organizationSearch, setOrganizationSearch] = useState("");
	const [error, setError] = useState<string | null>(null);
	const hasCallback = Boolean(port && state);
	const onboarding = useOsOnboardingState({ enabled: hasCallback });
	const [requestedOrganizationHandled, setRequestedOrganizationHandled] =
		useState(false);

	const organizations = useQuery({
		...cliWorkspacesDirectoryQueryOptions(),
		// Do not expose a placeholder personal organization to the CLI. A fresh
		// account first completes the same central OS onboarding as the launcher.
		enabled: hasCallback && onboarding.isReady,
	});
	const canSelectPlatformAdministration =
		organizations.data?.canSelectPlatformAdministration === true;
	const scopes = useMemo(
		() =>
			canSelectPlatformAdministration
				? selectedScopes
				: selectedScopes.filter((scope) => scope !== "platform:admin"),
		[canSelectPlatformAdministration, selectedScopes],
	);
	const items = useMemo(
		() => organizations.data?.data ?? [],
		[organizations.data],
	);
	const selectingMultiple = !requestedOrganization;
	const selectableItems = items.filter(
		(item) => item.org.provisionComplete && item.org.descopeTenantId,
	);
	const selectedOrganizations = selectedSlugs.flatMap((slug) => {
		const item = selectableItems.find(({ org }) => org.slug === slug);
		return item
			? [
					{
						id: slug,
						organizationId: item.org.organizationId,
						name: item.org.name,
					},
				]
			: [];
	});
	const connectionOffers = useCliLoginConnectionOffers(
		selectedOrganizations,
		scopes,
		selectingMultiple && step !== "organizations",
	);

	useEffect(() => {
		if (
			!requestedOrganization ||
			requestedOrganizationHandled ||
			!organizations.isSuccess
		) {
			return;
		}
		setRequestedOrganizationHandled(true);
		const handoff = resolveRequestedCliLoginHandoff(
			{ ...request, requestedOrganization },
			items,
		);
		if ("error" in handoff) {
			setError(handoff.error);
			return;
		}
		setRedirectingSlug(handoff.organization);
		window.location.replace(handoff.target);
	}, [
		items,
		organizations.isSuccess,
		request,
		requestedOrganization,
		requestedOrganizationHandled,
	]);

	if (!port || !state) return <CliLoginMissingRequest />;

	function follow(handoff: CliLoginHandoff) {
		if ("error" in handoff) {
			setError(handoff.error);
			return;
		}
		setRedirectingSlug(handoff.organization);
		window.location.replace(handoff.target);
	}

	function choose(slug: string, tenant: string) {
		follow(cliLoginOrganizationHandoff(request, slug, tenant));
	}

	function chooseSelected() {
		const handoff = resolveCliLoginBatchHandoff(
			request,
			items,
			selectedSlugs,
			scopes,
		);
		if (handoff) follow(handoff);
	}

	if (onboarding.isLoading) return <CliLoginPreparing />;

	if (onboarding.error) {
		return (
			<CliLoginOnboardingFailed
				error={onboarding.error}
				onRetry={onboarding.refetch}
			/>
		);
	}

	if (onboarding.onboardingOwner) {
		return (
			<OrganizationOnboardingForm
				email={identity.email}
				organization={{
					id: onboarding.onboardingOwner.organizationId,
					name: onboarding.onboardingOwner.organizationName,
					slug: onboarding.onboardingOwner.organizationSlug,
				}}
				localEvaluation={false}
				completionTarget="cli"
				onComplete={async (organization) => {
					try {
						const workspace = await osApi.directory.resolveWorkspace({
							organizationId: organization.id,
						});
						const tenant = workspace?.org.descopeTenantId;
						if (!tenant) throw new Error("missing tenant binding");
						choose(organization.slug, tenant);
					} catch {
						setError("Your organization isn’t ready to connect yet.");
					}
				}}
			/>
		);
	}

	const redirecting = redirectingSlug !== null;
	const searchTerm = organizationSearch.trim().toLowerCase();
	const visibleItems =
		selectingMultiple && searchTerm
			? items.filter((item) =>
					`${item.org.name} ${item.org.slug}`
						.toLowerCase()
						.includes(searchTerm),
				)
			: items;

	const app = request.runTasks ? "Tedix Desktop" : "Tedix CLI";
	return (
		<ConsentRequestSummary
			title={
				!selectingMultiple
					? IDENTITY_JOURNEY_COPY.workspaceSelection.title
					: undefined
			}
			step={selectingMultiple ? step : undefined}
			headingRef={selectingMultiple ? headingRef : undefined}
			userEmail={identity.email}
			logoutHref={logoutHref}
			description={
				!selectingMultiple
					? `Choose where to connect ${app}. You’ll review access before you approve it.`
					: step === "permissions"
						? request.runTasks
							? `To let agents work on this ${computer}, choose Run tasks for Tedix Desktop.`
							: "Choose what Tedix CLI can do in your organizations."
						: step === "organizations"
							? `Choose where ${app} can use these permissions.`
							: `Check what ${app} will request before you continue.`
			}
		>
			{error ? (
				<Alert variant="destructive">
					<AlertTitle>Sign-in failed</AlertTitle>
					<AlertDescription>{error}</AlertDescription>
				</Alert>
			) : null}
			{organizations.isError ? (
				<LoadError
					title="Could not load your organizations"
					error={organizations.error}
					onRetry={() => {
						void organizations.refetch();
					}}
					retrying={organizations.isFetching}
				/>
			) : null}

			{selectingMultiple && step === "permissions" ? (
				<>
					<CliLoginPermissions
						canSelectPlatformAdministration={canSelectPlatformAdministration}
						value={scopes}
						onChange={setScopes}
						preset={preset}
						onPresetChange={setPreset}
						disabled={redirecting}
					/>
					<CliLoginUnavailablePermissions
						organizations={selectedOrganizations}
						scopes={scopes}
						offers={connectionOffers}
					/>
					<ConsentFooter>
						<Button
							disabled={scopes.length === 0 || redirecting}
							onClick={() => setStep("organizations")}
						>
							Choose organizations
						</Button>
					</ConsentFooter>
				</>
			) : selectingMultiple && step === "review" ? (
				<>
					<Surface className="grid gap-2 p-3">
						<Text as="h2" role="body" weight="semibold">
							Organizations
						</Text>
						<ConsentOrganizationChips organizations={selectedOrganizations} />
					</Surface>
					<Text as="h2" role="body" weight="semibold">
						Requested permissions
					</Text>
					<CliLoginUnavailablePermissions
						organizations={selectedOrganizations}
						scopes={scopes}
						offers={connectionOffers}
					/>
					<ConsentReviewPermissions
						permissions={cliLoginSelectedPermissions(scopes)}
					/>
					<Alert>
						<AlertTitle>Confirm your permissions on the next page</AlertTitle>
						<AlertDescription>
							{preset === "custom"
								? "Choose Custom again and select the permissions listed above."
								: `Choose ${consentPresetName(preset)} again to confirm this access level.`}
						</AlertDescription>
					</Alert>
					<ConsentFooter>
						<Button
							variant="outline"
							onClick={() => setStep("organizations")}
							disabled={redirecting}
						>
							Edit organizations
						</Button>
						<Button
							onClick={chooseSelected}
							disabled={
								redirecting ||
								connectionOffers.checking ||
								selectedOrganizations.length !== selectedSlugs.length ||
								selectedOrganizations.length === 0 ||
								scopes.length === 0
							}
						>
							Continue sign-in
						</Button>
					</ConsentFooter>
				</>
			) : organizations.isLoading ? (
				<ListSkeleton />
			) : items.length === 0 && !organizations.isError ? (
				<Empty
					appearance="quiet"
					description="Your account is not a member of any Tedix organization yet."
					title="No organizations"
				/>
			) : (
				<div className="grid gap-3">
					{selectingMultiple ? (
						<div className="grid gap-2">
							<Text role="label" tone="secondary">
								{selectedOrganizations.length} selected
							</Text>
							<ConsentOrganizationChips organizations={selectedOrganizations} />
							<Input
								type="search"
								aria-label="Search organizations"
								placeholder="Search organizations…"
								value={organizationSearch}
								onChange={(event) => setOrganizationSearch(event.target.value)}
							/>
							{!searchTerm ? (
								<Button
									variant="ghost"
									disabled={redirecting || selectableItems.length === 0}
									onClick={() =>
										setSelectedSlugs(
											selectedSlugs.length === selectableItems.length
												? []
												: selectableItems.map((item) => item.org.slug),
										)
									}
								>
									{selectedSlugs.length === selectableItems.length
										? "Deselect all"
										: "Select all current organizations"}
								</Button>
							) : null}
						</div>
					) : null}
					{visibleItems.length === 0 ? (
						<Text role="body" tone="secondary">
							No organizations match your search.
						</Text>
					) : (
						<CliLoginOrganizationList
							items={visibleItems}
							selectingMultiple={selectingMultiple}
							selectedSlugs={selectedSlugs}
							onSelectedSlugsChange={setSelectedSlugs}
							redirectingSlug={redirectingSlug}
							onChoose={choose}
						/>
					)}
				</div>
			)}
			{selectingMultiple && step === "organizations" ? (
				<ConsentFooter>
					<Button
						multiline
						variant="outline"
						onClick={() => setStep("permissions")}
						disabled={redirecting}
					>
						Edit permissions
					</Button>
					<Button
						multiline
						onClick={() => setStep("review")}
						disabled={
							redirecting ||
							selectedOrganizations.length !== selectedSlugs.length ||
							selectedOrganizations.length === 0
						}
					>
						Review access for {selectedSlugs.length}{" "}
						{selectedSlugs.length === 1 ? "organization" : "organizations"}
					</Button>
				</ConsentFooter>
			) : null}
		</ConsentRequestSummary>
	);
}
