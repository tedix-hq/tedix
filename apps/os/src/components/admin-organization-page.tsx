import { LoadingArea } from "@/components/loading-area";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
/**
 * Admin › Organization
 *
 * Organization profile and settings on the `organizations` and `billing`
 * contracts: profile CRUD, subscription, plan features, SSO administration,
 * and the owner-only danger zone.
 *
 * The organization id comes from the credential-resolved operational context —
 * never from the hostname or a path segment. Section access is gated once by
 * the /admin layout; the API re-checks authority on every read and write. The
 * one page-level authority fork is the danger zone: `organizations.delete`
 * refuses any non-owner membership server-side, so the section renders only
 * for `authority.role === "owner"` — mirroring the guard, not replacing it.
 *
 * The settings sections load lazily so the route chunk
 * stays a composition shell.
 */

import { useQuery } from "@tanstack/react-query";
import type { OrganizationFeatures } from "@tedix/api-contract/schemas/organization-metadata";
import { lazy, Suspense } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { PageShell } from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { SettingsSectionLayout } from "@/components/settings-section-navigation";
import {
	organizationDetailQueryOptions,
	organizationFeaturesQueryOptions,
} from "@/lib/query-options/admin";

import { useOsOperationalContext } from "@/lib/use-os-preferences";

const OrganizationProfileForm = lazy(() =>
	import("@/components/organization-profile-form").then((mod) => ({
		default: mod.OrganizationProfileForm,
	})),
);

const OrganizationInboundClientsSection = lazy(() =>
	import("@/components/organization-inbound-clients-section").then((mod) => ({
		default: mod.OrganizationInboundClientsSection,
	})),
);

const OrganizationPurposeSection = lazy(() =>
	import("@/components/organization-purpose-section").then((mod) => ({
		default: mod.OrganizationPurposeSection,
	})),
);

const OrganizationSignInsSection = lazy(() =>
	import("@/components/organization-sign-ins-section").then((mod) => ({
		default: mod.OrganizationSignInsSection,
	})),
);

const OrganizationAppearanceForm = lazy(() =>
	import("@/components/organization-appearance-form").then((mod) => ({
		default: mod.OrganizationAppearanceForm,
	})),
);

const OrganizationChatModelsSection = lazy(() =>
	import("@/components/organization-chat-models-section").then((mod) => ({
		default: mod.OrganizationChatModelsSection,
	})),
);
const OrganizationModelFallbackForm = lazy(() =>
	import("@/components/organization-model-fallback-form").then((mod) => ({
		default: mod.OrganizationModelFallbackForm,
	})),
);

const FeaturesSection = lazy(() =>
	import("@/components/organization-features-section").then((mod) => ({
		default: mod.FeaturesSection,
	})),
);

const AdminPortalSection = lazy(() =>
	import("@/components/organization-admin-portal-section").then((mod) => ({
		default: mod.AdminPortalSection,
	})),
);

const SsoSection = lazy(() =>
	import("@/components/organization-sso-section").then((mod) => ({
		default: mod.SsoSection,
	})),
);

const ORGANIZATION_SECTION_ITEMS = [
	["Profile", "organization-profile"],
	["Purpose", "organization-purpose"],
	["Data residency", "organization-data-residency"],
	["Appearance", "organization-appearance"],
	["Plan", "organization-billing"],
	["Sign-in", "organization-authentication"],
	["Workspace template sets", "organization-workspace-template-sets"],
] as const;

const ORGANIZATION_OWNER_SECTION_ITEMS = [
	...ORGANIZATION_SECTION_ITEMS,
	["Delegated approvals", "organization-delegated-approvals"],
	["Work proposals", "organization-work-proposals"],
	["Project sections", "organization-portfolio"],
	["Danger", "organization-danger"],
] as const;

const ArchivedCleanupPreview = lazy(() =>
	import("@/components/archived-cleanup-preview").then((mod) => ({
		default: mod.ArchivedCleanupPreview,
	})),
);

const DangerZone = lazy(() =>
	import("@/components/organization-danger-zone").then((mod) => ({
		default: mod.DangerZone,
	})),
);

function OrganizationPagePending() {
	return (
		<div
			role="status"
			aria-busy="true"
			aria-label="Loading organization settings"
			className="grid gap-tedix-section"
		>
			<Skeleton className="h-9 w-full" />
			<div className="grid gap-3">
				<Skeleton className="h-5 w-28" />
				<Skeleton className="h-9 w-full" />
				<Skeleton className="h-9 w-full" />
			</div>
		</div>
	);
}

export function AdminOrganizationPage() {
	const context = useOsOperationalContext();

	return (
		<PageShell
			width="md"
			title="Organization profile"
			description="Your organization’s name, address, look, plan and how people sign in."
		>
			{context.isPending ? (
				<OrganizationPagePending />
			) : context.isError || !context.data ? (
				<LoadError
					title="Organization settings are unavailable"
					error={context.error}
					onRetry={() => {
						void context.refetch();
					}}
					retrying={context.isFetching}
				/>
			) : (
				<AdminOrganizationBody
					organizationId={context.data.organization.id}
					isOwner={context.data.authority.role === "owner"}
					canManageBilling={context.data.authority.permissions.includes(
						"billing:manage",
					)}
				/>
			)}
		</PageShell>
	);
}

function AdminOrganizationBody({
	organizationId,
	isOwner,
	canManageBilling,
}: {
	organizationId: string;
	isOwner: boolean;
	canManageBilling: boolean;
}) {
	const detailQuery = useQuery(organizationDetailQueryOptions(organizationId));
	const featuresQuery = useQuery(
		organizationFeaturesQueryOptions(organizationId),
	);

	if (detailQuery.isPending) return <OrganizationPagePending />;
	if (detailQuery.isError || !detailQuery.data) {
		return (
			<LoadError
				title="The organization could not be read"
				error={detailQuery.error}
				onRetry={() => {
					void detailQuery.refetch();
				}}
				retrying={detailQuery.isFetching}
			/>
		);
	}

	const organization = detailQuery.data;
	// Features degrade quietly: the page still renders profile, subscription,
	// and danger zone when the features read fails.
	const features: OrganizationFeatures = featuresQuery.data ?? {};
	const ssoEnabled = features.sso || false;

	return (
		<SettingsSectionLayout
			ariaLabel="Organization settings sections"
			items={
				isOwner ? ORGANIZATION_OWNER_SECTION_ITEMS : ORGANIZATION_SECTION_ITEMS
			}
		>
			<div id="organization-profile" className="scroll-mt-24">
				<Suspense fallback={<LoadingArea className="h-24" />}>
					<OrganizationProfileForm
						organizationId={organization.id}
						defaultValues={{
							name: organization.name,
							slug: organization.slug,
							logoUrl: organization.logoUrl,
							description: organization.description,
							website: organization.metadata?.website || null,
							contactEmail: organization.metadata?.contactEmail || null,
							dispatcherHealth: organization.metadata?.dispatcherHealth,
						}}
					/>
				</Suspense>
			</div>

			<div id="organization-purpose" className="scroll-mt-24">
				<Suspense fallback={<LoadingArea className="h-24" />}>
					<OrganizationPurposeSection />
				</Suspense>
			</div>

			<div id="organization-data-residency" className="scroll-mt-24">
				<WorkspaceAppRenderer
					manifest={{
						entry: "tedix:app/data-residency",
						capabilities: [],
						config: { organizationId },
					}}
				/>
			</div>

			<Suspense fallback={<LoadingArea className="h-24" />}>
				<OrganizationChatModelsSection
					organizationId={organization.id}
					initialPreferences={organization.metadata?.chatModels}
				/>
			</Suspense>

			<Suspense fallback={<LoadingArea className="h-24" />}>
				<OrganizationModelFallbackForm
					organizationId={organization.id}
					initialPolicy={organization.metadata?.modelFallback}
				/>
			</Suspense>

			<div id="organization-appearance" className="scroll-mt-24">
				<Suspense fallback={<LoadingArea className="h-24" />}>
					<OrganizationAppearanceForm
						organizationId={organization.id}
						initialTheme={organization.metadata?.osTheme}
					/>
				</Suspense>
			</div>

			<div id="organization-billing" className="scroll-mt-24 space-y-8">
				{canManageBilling && (
					<Button
						render={<a href="/admin/billing?tab=plan" />}
						size="sm"
						variant="secondary"
					>
						Change plan in Billing
					</Button>
				)}

				{featuresQuery.isError ? (
					<LoadError
						title="Plan features could not be read"
						error={featuresQuery.error}
						onRetry={() => {
							void featuresQuery.refetch();
						}}
						retrying={featuresQuery.isFetching}
					/>
				) : featuresQuery.data ? (
					<Suspense fallback={<LoadingArea className="h-24" />}>
						<FeaturesSection features={features} />
					</Suspense>
				) : (
					<LoadingArea className="h-24" label="Loading plan features" />
				)}
			</div>

			<div id="organization-authentication" className="scroll-mt-24 space-y-8">
				<Suspense fallback={<LoadingArea className="h-24" />}>
					<AdminPortalSection
						descopeTenantId={organization.descopeTenantId}
						ssoEnabled={ssoEnabled}
					/>
				</Suspense>

				{ssoEnabled && (
					<Suspense fallback={<LoadingArea className="h-24" />}>
						<SsoSection
							organizationId={organization.id}
							descopeTenantId={organization.descopeTenantId}
						/>
					</Suspense>
				)}

				<Suspense fallback={<LoadingArea className="h-24" />}>
					<OrganizationInboundClientsSection organizationId={organization.id} />
				</Suspense>

				<Suspense fallback={<LoadingArea className="h-24" />}>
					<OrganizationSignInsSection
						organizationId={organization.id}
						organizationName={organization.name}
						descopeTenantId={organization.descopeTenantId}
					/>
				</Suspense>
			</div>

			<div id="organization-workspace-template-sets" className="scroll-mt-24">
				<WorkspaceAppRenderer
					manifest={{
						entry: "tedix:app/workspace-template-settings",
						capabilities: [],
						config: { organizationId },
					}}
				/>
			</div>

			{isOwner && (
				<div id="organization-delegated-approvals" className="scroll-mt-24">
					<WorkspaceAppRenderer
						manifest={{
							entry: "tedix:app/delegated-approval-settings",
							capabilities: [],
							config: { organizationId },
						}}
					/>
				</div>
			)}

			{isOwner && (
				<div id="organization-work-proposals" className="scroll-mt-24">
					<WorkspaceAppRenderer
						manifest={{
							entry: "tedix:app/work-proposal-triage-settings",
							capabilities: [],
							config: { organizationId },
						}}
					/>
				</div>
			)}

			{isOwner && (
				<div id="organization-portfolio" className="scroll-mt-24">
					<WorkspaceAppRenderer
						manifest={{
							entry: "tedix:app/portfolio-settings",
							capabilities: [],
						}}
					/>
				</div>
			)}

			<div id="organization-archived-cleanup" className="scroll-mt-24">
				<Suspense fallback={<LoadingArea className="h-24" />}>
					<ArchivedCleanupPreview />
				</Suspense>
			</div>

			{isOwner && (
				<div id="organization-danger" className="scroll-mt-24">
					<Suspense fallback={<LoadingArea className="h-24" />}>
						<DangerZone
							organizationId={organization.id}
							organizationName={organization.name}
						/>
					</Suspense>
				</div>
			)}
		</SettingsSectionLayout>
	);
}
