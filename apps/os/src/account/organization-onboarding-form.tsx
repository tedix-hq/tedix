import { Check } from "@phosphor-icons/react";
import { useStore } from "@tanstack/react-form";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import * as z from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { resolveOsPlatformDomain } from "@/shared/os-tenant";
import { OS_LOGOUT_PATH } from "@/shared/session-status";
import { AccountFocusPanel } from "./account-frame";
import {
	buildLocalOsUrl,
	buildTenantOsUrl,
	displayHost,
	suggestOsOrganizationSlug,
} from "./launcher-routing";

/** Debounce before the pre-submit availability read fires while the user types. */
const SLUG_AVAILABILITY_DEBOUNCE_MS = 350;

/**
 * A syntactically valid DNS label — the same shape the API's hostname grammar
 * accepts. The pre-submit availability check only fires for a well-formed slug;
 * the server stays the uniqueness and grammar authority.
 */
const WELL_FORMED_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const organizationOnboardingSchema = z.object({
	name: z.string().trim().min(1, "Enter an organization name.").max(120),
	slug: z
		.string()
		.trim()
		.regex(WELL_FORMED_SLUG, "Enter a valid organization URL."),
});

interface OnboardingOrganization {
	id: string;
	name: string;
	slug: string;
}

/** Long enough to read "Your organization is ready", short enough to feel instant. */
const ONBOARDING_SUCCESS_NAVIGATE_DELAY_MS = 1200;

/**
 * Matches the typed oRPC CONFLICT error the API throws when the requested
 * organization URL is already taken. Every other failure — most importantly the
 * non-atomic provisioning SERVICE_UNAVAILABLE — is a retry-the-same-submit
 * case, because the server reuses whatever it already provisioned.
 */
function isSlugConflictError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "CONFLICT"
	);
}

function OrganizationOnboardingFormView({
	email,
	initialName,
	initialSlug,
	organizationSlug,
	onEdit,
	onRetry,
	onSubmit,
	provisioningError = false,
	slugConflictMessage,
	submitting,
	successUrl = null,
	localEvaluation = false,
	localPort = "3030",
	completionTarget = "workspace",
}: {
	email: string;
	initialName: string;
	initialSlug: string;
	organizationSlug?: string;
	/** Clears a rejected submit while the user corrects either field. */
	onEdit?: () => void;
	/** Re-runs the same mutation after a provisioning failure. */
	onRetry?: () => void;
	onSubmit: (value: z.output<typeof organizationOnboardingSchema>) => void;
	/** Non-conflict failure: provisioning/SERVICE_UNAVAILABLE and everything else. */
	provisioningError?: boolean;
	/** CONFLICT: the requested organization URL is taken; keep the form enabled. */
	slugConflictMessage?: string;
	/**
	 * A confirmed pre-submit availability failure for the current slug. Unlike a
	 * post-submit CONFLICT, this disables submit so the user cannot fire a call
	 * that is already known to fail. An in-flight check must NOT set this.
	 */
	submitting: boolean;
	/** When set, the organization exists: render the completion moment instead of the form. */
	successUrl?: string | null;
	localEvaluation?: boolean;
	localPort?: string;
	completionTarget?: "workspace" | "cli";
}) {
	const [slugEdited, setSlugEdited] = useState(false);
	const form = useZodForm({
		schema: organizationOnboardingSchema,
		defaultValues: { name: initialName, slug: initialSlug },
		onSubmit: ({ value }) => onSubmit(value),
	});
	const { name, slug } = useStore(form.store, (state) => state.values);
	const [debouncedSlug, setDebouncedSlug] = useState(slug);
	const [unavailableSlug, setUnavailableSlug] = useState<string | null>(null);
	useEffect(() => {
		const handle = window.setTimeout(
			() => setDebouncedSlug(slug),
			SLUG_AVAILABILITY_DEBOUNCE_MS,
		);
		return () => window.clearTimeout(handle);
	}, [slug]);
	const slugCheckEnabled =
		debouncedSlug.length > 0 &&
		WELL_FORMED_SLUG.test(debouncedSlug) &&
		debouncedSlug !== organizationSlug;
	useEffect(() => {
		if (!slugCheckEnabled) {
			setUnavailableSlug(null);
			return;
		}
		let active = true;
		void osApi.organizations
			.isSlugAvailable({ slug: debouncedSlug })
			.then((result) => {
				if (active) setUnavailableSlug(result.available ? null : debouncedSlug);
			})
			.catch(() => {
				if (active) setUnavailableSlug(null);
			});
		return () => {
			active = false;
		};
	}, [slugCheckEnabled, debouncedSlug]);
	const slugUnavailable = unavailableSlug !== null && unavailableSlug === slug;
	const workspaceUrl = localEvaluation
		? buildLocalOsUrl(slug, localPort)
		: buildTenantOsUrl(slug, resolveOsPlatformDomain(window.location.hostname));
	const valid =
		name.trim().length > 0 && workspaceUrl !== null && !slugUnavailable;
	if (successUrl) {
		return (
			<AccountFocusPanel title="Your organization is ready">
				<div className="grid justify-items-start gap-2.5" role="status">
					<span
						className="grid size-11 place-items-center rounded-full bg-kumo-fill text-kumo-brand"
						aria-hidden="true"
					>
						<Check size={24} weight="bold" />
					</span>
					<Link className="break-all font-mono" href={successUrl}>
						{displayHost(successUrl)}
					</Link>
					<Text role="control" tone="secondary">
						Opening your organization…
					</Text>
				</div>
			</AccountFocusPanel>
		);
	}
	return (
		<AccountFocusPanel
			title={localEvaluation ? "Name your OS" : "Create your organization"}
			description={
				localEvaluation
					? "Start with an empty organization on this machine. Choose its name and local address."
					: "Choose a name and web address for your organization. Tedix Cloud is in private beta, by invitation."
			}
		>
			<div className="grid gap-4">
				{email ? (
					<Text role="control" tone="secondary">
						{localEvaluation ? "Local profile" : "Signed in as"}{" "}
						<Text as="span" role="control" weight="semibold">
							{email}
						</Text>
						{localEvaluation ? null : (
							<>
								{" · "}
								<Link href={OS_LOGOUT_PATH}>Sign out</Link>
							</>
						)}
					</Text>
				) : null}
				<form
					className="mt-1 grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (!slugUnavailable) void form.handleSubmit();
					}}
				>
					<FormField form={form} name="name" label="Organization name">
						{(field, meta) => (
							<Input
								id={meta.id}
								name={field.name}
								value={field.state.value}
								onBlur={field.handleBlur}
								aria-labelledby={`${meta.id}-label`}
								aria-invalid={meta.invalid || undefined}
								aria-describedby={meta.descriptionId}
								aria-errormessage={meta.errorId}
								placeholder="Acme Studio"
								autoComplete="organization"
								autoFocus
								disabled={submitting}
								onChange={(event) => {
									onEdit?.();
									field.handleChange(event.target.value);
									if (!slugEdited)
										form.setFieldValue(
											"slug",
											suggestOsOrganizationSlug(
												event.target.value,
												organizationSlug,
											),
										);
								}}
							/>
						)}
					</FormField>
					<FormField form={form} name="slug" label="Organization URL">
						{(field, meta) => (
							<Input
								id={meta.id}
								name={field.name}
								value={field.state.value}
								onBlur={field.handleBlur}
								aria-labelledby={`${meta.id}-label`}
								aria-describedby={meta.descriptionId}
								aria-errormessage={meta.errorId}
								placeholder="acme-studio"
								autoCapitalize="none"
								autoComplete="off"
								spellCheck={false}
								disabled={submitting}
								aria-invalid={
									slugConflictMessage || slugUnavailable ? true : meta.invalid
								}
								onChange={(event) => {
									onEdit?.();
									setSlugEdited(true);
									field.handleChange(
										suggestOsOrganizationSlug(
											event.target.value,
											organizationSlug,
										),
									);
								}}
							/>
						)}
					</FormField>
					{slugConflictMessage || slugUnavailable ? (
						<div className="-mt-2" role="alert">
							<Text role="label" tone="error">
								{slugConflictMessage ?? "That organization URL is taken."} Pick
								a different organization URL above.
							</Text>
						</div>
					) : null}
					<Text
						role="label"
						tone="mono-secondary"
						className="-mt-2 break-all"
						aria-live="polite"
					>
						{workspaceUrl ??
							(localEvaluation
								? `http://your-os.localhost${localPort ? `:${localPort}` : ""}/`
								: "https://your-organization.os.tedix.dev/")}
					</Text>
					{provisioningError && !submitting ? (
						<Alert variant="destructive">
							<AlertTitle>
								Something went wrong preparing your organization.
							</AlertTitle>
							<AlertDescription>
								<p>
									Retrying is safe: setup resumes where it stopped and reuses
									anything already provisioned.
								</p>
								{onRetry ? (
									<Button
										type="button"
										variant="secondary"
										size="sm"
										onClick={onRetry}
									>
										Try again
									</Button>
								) : null}
							</AlertDescription>
						</Alert>
					) : null}
					<Text
						role="label"
						tone="secondary"
						className="-mt-1.5 min-h-4.5"
						aria-live="polite"
					>
						{submitting
							? "Setting up your organization… this can take a few seconds."
							: null}
					</Text>
					<Button
						type="submit"
						size="lg"
						loading={submitting}
						disabled={!valid || submitting}
						// While provisioning runs, the button is disabled only to block a
						// double submit — keep it visually strong instead of ghosted so
						// the screen still reads as actively working.
						className={submitting ? "w-full disabled:opacity-100" : "w-full"}
					>
						{localEvaluation
							? "Start my OS"
							: completionTarget === "cli"
								? "Create organization and continue"
								: "Create organization"}
					</Button>
				</form>
				<Text role="caption" tone="secondary" className="pt-1 text-center">
					{localEvaluation
						? "Your organization's data stays on this machine. If you enable AI, prompts are sent to your configured provider and may incur charges. No Tedix Cloud account is needed."
						: completionTarget === "cli"
							? "Tedix creates your organization, then returns you to the CLI on your device."
							: "Your organization gets its own private address. Invite your team and adjust settings once you're in."}
				</Text>
			</div>
		</AccountFocusPanel>
	);
}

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
	const slugConflict =
		complete.error !== null && isSlugConflictError(complete.error);

	return (
		<OrganizationOnboardingFormView
			email={email}
			initialName={organization?.name ?? ""}
			initialSlug={organization?.slug ?? ""}
			organizationSlug={organization?.slug}
			onEdit={() => complete.reset()}
			slugConflictMessage={
				slugConflict
					? `${complete.variables?.slug ?? "That organization"}.os.tedix.dev is already taken.`
					: undefined
			}
			provisioningError={complete.error !== null && !slugConflict}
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
