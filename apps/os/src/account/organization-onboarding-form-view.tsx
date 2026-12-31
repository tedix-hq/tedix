import { Check } from "@phosphor-icons/react";
import { useStore } from "@tanstack/react-form";
import { useEffect, useState } from "react";
import * as z from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { germanCopy, isGermanOsLocale } from "@/shared/os-copy-de";
import { signOut } from "@/lib/sign-out-cleanup";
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

export const organizationOnboardingSchema = z.object({
	name: z
		.string()
		.trim()
		.min(1, {
			error: () =>
				germanCopy(
					"Enter an organization name.",
					"Gib einen Namen für die Organisation ein.",
				),
		})
		.max(120, {
			error: () =>
				isGermanOsLocale()
					? "Der Name darf höchstens 120 Zeichen lang sein."
					: undefined,
		}),
	slug: z
		.string()
		.trim()
		.regex(WELL_FORMED_SLUG, {
			error: () =>
				germanCopy(
					"Enter a valid organization URL.",
					"Gib eine gültige Organisationsadresse ein.",
				),
		}),
});

export function OrganizationOnboardingFormView({
	email,
	initialName,
	initialSlug,
	organizationSlug,
	onEdit,
	onRetry,
	onSubmit,
	creationUnavailable = false,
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
	/** The signed-in account was denied when creating a new organization. */
	creationUnavailable?: boolean;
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
			<AccountFocusPanel
				title={germanCopy(
					"Your organization is ready",
					"Deine Organisation ist bereit",
				)}
			>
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
						{germanCopy(
							"Opening your organization…",
							"Deine Organisation wird geöffnet …",
						)}
					</Text>
				</div>
			</AccountFocusPanel>
		);
	}
	return (
		<AccountFocusPanel
			title={
				localEvaluation
					? germanCopy("Name your OS", "Gib deinem OS einen Namen")
					: germanCopy("Create your organization", "Organisation erstellen")
			}
			description={
				localEvaluation
					? germanCopy(
							"Start with an empty organization on this machine. Choose its name and local address.",
							"Beginne mit einer leeren Organisation auf diesem Gerät. Wähle einen Namen und eine lokale Adresse.",
						)
					: germanCopy(
							"Choose a name and web address for your organization. Tedix Cloud is in private beta, by invitation.",
							"Wähle einen Namen und eine Webadresse für deine Organisation. Tedix Cloud ist in der privaten Beta nur auf Einladung verfügbar.",
						)
			}
		>
			<div className="grid gap-4">
				{email ? (
					<Text role="control" tone="secondary">
						{localEvaluation
							? germanCopy("Local profile", "Lokales Profil")
							: germanCopy("Signed in as", "Angemeldet als")}{" "}
						<Text as="span" role="control" weight="semibold">
							{email}
						</Text>
						{localEvaluation ? null : (
							<>
								{" · "}
								<Link
									href={OS_LOGOUT_PATH}
									onClick={(event) => void signOut(event)}
								>
									{germanCopy("Sign out", "Abmelden")}
								</Link>
							</>
						)}
					</Text>
				) : null}
				{creationUnavailable ? (
					<Alert variant="destructive">
						<AlertTitle>
							{germanCopy(
								"This account can’t create an organization.",
								"Dieses Konto kann keine Organisation erstellen.",
							)}
						</AlertTitle>
						<AlertDescription>
							<p>
								{germanCopy(
									"Only a verified person can create an organization for themselves. Sign out and sign in with your personal account, or ask an organization admin to invite you to an existing organization.",
									"Nur verifizierte Personen können eine eigene Organisation erstellen. Melde dich ab und mit deinem persönlichen Konto wieder an oder bitte die Administration einer bestehenden Organisation um eine Einladung.",
								)}
							</p>
						</AlertDescription>
					</Alert>
				) : null}
				<form
					className="mt-1 grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (!slugUnavailable && !creationUnavailable)
							void form.handleSubmit();
					}}
				>
					<FormField
						form={form}
						name="name"
						label={germanCopy("Organization name", "Name der Organisation")}
					>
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
								disabled={submitting || creationUnavailable}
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
					<FormField
						form={form}
						name="slug"
						label={germanCopy("Organization URL", "Organisationsadresse")}
					>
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
								disabled={submitting || creationUnavailable}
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
								{slugConflictMessage ??
									germanCopy(
										"That organization URL is taken.",
										"Diese Organisationsadresse ist vergeben.",
									)}{" "}
								{germanCopy(
									"Pick a different organization URL above.",
									"Wähle oben eine andere Organisationsadresse.",
								)}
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
								{germanCopy(
									"Something went wrong preparing your organization.",
									"Deine Organisation konnte nicht eingerichtet werden.",
								)}
							</AlertTitle>
							<AlertDescription>
								<p>
									{germanCopy(
										"Retrying is safe: setup resumes where it stopped and reuses anything already provisioned.",
										"Du kannst es erneut versuchen. Die Einrichtung wird an derselben Stelle fortgesetzt und verwendet bereits eingerichtete Dienste weiter.",
									)}
								</p>
								{onRetry ? (
									<Button
										type="button"
										variant="secondary"
										size="sm"
										onClick={onRetry}
									>
										{germanCopy("Try again", "Erneut versuchen")}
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
							? germanCopy(
									"Setting up your organization… this can take a few seconds.",
									"Deine Organisation wird eingerichtet. Das kann einige Sekunden dauern.",
								)
							: null}
					</Text>
					<Button
						type="submit"
						size="lg"
						loading={submitting}
						disabled={!valid || submitting || creationUnavailable}
						// While provisioning runs, the button is disabled only to block a
						// double submit — keep it visually strong instead of ghosted so
						// the screen still reads as actively working.
						className={submitting ? "w-full disabled:opacity-100" : "w-full"}
					>
						{localEvaluation
							? germanCopy("Start my OS", "Mein OS starten")
							: completionTarget === "cli"
								? germanCopy(
										"Create organization and continue",
										"Organisation erstellen und weiter",
									)
								: germanCopy("Create organization", "Organisation erstellen")}
					</Button>
				</form>
				<Text role="caption" tone="secondary" className="pt-1 text-center">
					{localEvaluation
						? germanCopy(
								"Your organization's data stays on this machine. If you enable AI, prompts are sent to your configured provider and may incur charges. No Tedix Cloud account is needed.",
								"Die Daten deiner Organisation bleiben auf diesem Gerät. Wenn du KI aktivierst, werden Anfragen an den gewählten Anbieter gesendet. Dabei können Kosten entstehen. Du brauchst kein Tedix-Cloud-Konto.",
							)
						: completionTarget === "cli"
							? germanCopy(
									"Tedix creates your organization, then returns you to the CLI on your device.",
									"Tedix erstellt deine Organisation und bringt dich dann zur Kommandozeile auf deinem Gerät zurück.",
								)
							: germanCopy(
									"Your organization gets its own private address. Invite your team and adjust settings once you're in.",
									"Deine Organisation bekommt eine eigene private Adresse. Danach kannst du dein Team einladen und die Einstellungen anpassen.",
								)}
				</Text>
			</div>
		</AccountFocusPanel>
	);
}
