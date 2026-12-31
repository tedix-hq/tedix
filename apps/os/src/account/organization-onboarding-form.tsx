import { useMutation } from "@tanstack/react-query";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { useRef, useState } from "react";
import type * as z from "zod";
import { osApi } from "@/lib/api";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";
import { resolveOsPlatformDomain } from "@/shared/os-tenant";
import { buildLocalOsUrl, buildTenantOsUrl } from "./launcher-routing";
import {
	OrganizationOnboardingFormView,
	type organizationOnboardingSchema,
} from "./organization-onboarding-form-view";

interface OnboardingOrganization {
	id: string;
	name: string;
	slug: string;
}

/** Long enough to read "Your organization is ready", short enough to feel instant. */
const ONBOARDING_SUCCESS_NAVIGATE_DELAY_MS = 1200;

export function OrganizationOnboardingForm({
	email,
	organization = null,
	localEvaluation,
	onComplete,
	completionTarget = "workspace",
}: {
	email: string;
	/** null: create a brand-new organization first, then complete onboarding. */
	organization?: OnboardingOrganization | null;
	localEvaluation: boolean;
	onComplete?: (organization: OnboardingOrganization) => void;
	completionTarget?: "workspace" | "cli";
}) {
	useOsLocale();
	// Seed the field with the org's OWN slug, which the bootstrap already minted
	// globally unique (`personal-<shortId>`). Deriving it from the generic
	// bootstrap NAME ("Personal Workspace") would collide across every signup.
	// A brand-new (`organization === null`) signup starts empty and re-slugs
	// live from the typed name below.
	const [successUrl, setSuccessUrl] = useState<string | null>(null);
	// Once a brand-new organization is created, retries (a provisioning
	// failure, an edited slug after a conflict) reuse it instead of minting
	// another org per attempt.
	const createdOrganization = useRef<OnboardingOrganization | null>(
		organization,
	);
	const complete = useMutation({
		mutationFn: async (
			value: z.output<typeof organizationOnboardingSchema>,
		) => {
			if (!createdOrganization.current) {
				const created = await osApi.organizations.create({
					name: value.name,
					slug: value.slug,
				});
				createdOrganization.current = {
					id: created.id,
					name: created.name,
					slug: created.slug,
				};
			}
			return osApi.organizations.completeOsOnboarding({
				organizationId: createdOrganization.current.id,
				name: value.name,
				slug: value.slug,
			});
		},
		onSuccess: (updated) => {
			if (onComplete) {
				onComplete(updated);
				return;
			}
			let target = localEvaluation
				? buildLocalOsUrl(updated.slug, window.location.port)
				: buildTenantOsUrl(
						updated.slug,
						resolveOsPlatformDomain(window.location.hostname),
					);
			if (!target) return;
			// Open the device setup prompt on the first visit to a newly created
			// workspace. The prompt remains optional and does not run local code.
			target = new URL("/workspaces?setup=1", target).href;
			// A brief "you're all set" moment before the organization opens. The
			// success card also renders the URL as a plain anchor, so a blocked
			// or failed navigation still leaves the user a manual path in.
			setSuccessUrl(target);
			window.setTimeout(() => {
				window.location.assign(target);
			}, ONBOARDING_SUCCESS_NAVIGATE_DELAY_MS);
		},
	});
	const errorCode = isRecord(complete.error) ? complete.error.code : undefined;
	const slugConflict = errorCode === "CONFLICT";
	// A denial during setup of an existing organization is a different failure.
	const creationUnavailable =
		createdOrganization.current === null && errorCode === "FORBIDDEN";

	return (
		<OrganizationOnboardingFormView
			email={email}
			initialName={organization?.name ?? ""}
			initialSlug={organization?.slug ?? ""}
			organizationSlug={organization?.slug}
			onEdit={() => complete.reset()}
			slugConflictMessage={
				slugConflict
					? germanCopy(
							`${complete.variables?.slug ?? "That organization"}.os.tedix.dev is already taken.`,
							complete.variables?.slug
								? `${complete.variables.slug}.os.tedix.dev ist bereits vergeben.`
								: "Diese Organisationsadresse ist bereits vergeben.",
						)
					: undefined
			}
			creationUnavailable={creationUnavailable}
			provisioningError={
				complete.error !== null && !slugConflict && !creationUnavailable
			}
			onRetry={() => complete.variables && complete.mutate(complete.variables)}
			successUrl={successUrl}
			localEvaluation={localEvaluation}
			localPort={window.location.port}
			completionTarget={completionTarget}
			submitting={complete.isPending}
			onSubmit={(value) => {
				if (complete.error !== null) complete.reset();
				complete.mutate(value);
			}}
		/>
	);
}
