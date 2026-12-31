import { LoadError } from "@/components/kumo/alert";
import { Skeleton } from "@/components/kumo/skeleton";
import { AccountFocusPanel } from "@/account/account-frame";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { resolveOsTenant } from "@/shared/os-tenant";
import { OrganizationOnboardingForm } from "@/account/organization-onboarding-form";
import { useOsOnboardingState } from "@/account/use-os-onboarding-state";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useOsIdentity } from "@/lib/use-os-identity";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";

// First-class first-run naming. Reached only when the caller has no provisioned
// OS membership yet but owns a bootstrapped organization; anyone already
// onboarded is bounced back to the picker so this URL never strands a member.
export const Route = createFileRoute("/_session/account/onboarding")({
	validateSearch: (search: Record<string, unknown>) => ({
		new:
			search.new === true || search.new === "1" || search.new === 1
				? (true as const)
				: undefined,
	}),
	component: AccountOnboardingRoute,
});

function AccountOnboardingRoute() {
	useOsLocale();
	const { new: createNew } = Route.useSearch();
	const setupTitle = germanCopy(
		"Set up your workspace",
		"Arbeitsbereich einrichten",
	);
	useDocumentTitle(
		createNew
			? germanCopy("Create a workspace", "Arbeitsbereich erstellen")
			: setupTitle,
	);
	const tenant = resolveOsTenant(window.location.hostname);
	const localEvaluation = tenant.kind === "local";
	const identity = useOsIdentity();
	const { items, onboardingOwner, isLoading, error, refetch } =
		useOsOnboardingState();

	// An already-onboarded member creating an additional workspace: the form
	// creates the organization itself, so no bootstrap state is needed and the
	// member bounce below must not apply.
	if (createNew && !localEvaluation) {
		return (
			<OrganizationOnboardingForm
				organization={null}
				email={identity.email}
				localEvaluation={false}
			/>
		);
	}

	if (isLoading) {
		return (
			<AccountFocusPanel isPending>
				<p className="sr-only" role="status">
					{germanCopy(
						"Preparing your workspace…",
						"Dein Arbeitsbereich wird vorbereitet …",
					)}
				</p>
				<div className="grid gap-4" aria-hidden="true">
					<Skeleton className="h-14" />
					<Skeleton className="h-14" />
					<Skeleton className="h-10" />
				</div>
			</AccountFocusPanel>
		);
	}
	if (error) {
		return (
			<AccountFocusPanel title={setupTitle}>
				<LoadError
					title={germanCopy(
						"Could not prepare your workspace",
						"Dein Arbeitsbereich konnte nicht vorbereitet werden",
					)}
					error={error}
					onRetry={refetch}
				/>
			</AccountFocusPanel>
		);
	}
	if (items.length > 0 || !onboardingOwner) {
		return <Navigate to="/account/organizations" replace />;
	}
	return (
		<OrganizationOnboardingForm
			organization={{
				id: onboardingOwner.organizationId,
				name: onboardingOwner.organizationName,
				slug: onboardingOwner.organizationSlug,
			}}
			email={identity.email}
			localEvaluation={localEvaluation}
		/>
	);
}
