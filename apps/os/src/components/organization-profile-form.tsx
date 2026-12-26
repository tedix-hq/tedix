/**
 * Organization profile CRUD (`organizations.update`).
 *
 * Invalidating only the membership list after an update would leave
 * `organizations.get` — the read rendering the very page that edited it —
 * stale until a hard reload. Every
 * write here invalidates the detail read, both membership list projections,
 * and the credential-resolved operational context (the shell renders the org
 * name/slug from it), all through generated keys.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import * as z from "zod";
import {
	DispatcherHealthSettingsSchema,
	resolveDispatcherHealthSettings,
	type DispatcherHealthSettings,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { FormInput } from "@/components/forms/form-input";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import {
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Separator } from "@/components/kumo/separator";
import { Text } from "@/components/kumo/text";
import { OrganizationLogoUpload } from "@/components/organization-logo-upload";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

const HEALTH_FIELDS = [
	[
		"staleAfterMinutes",
		"Runner quiet time (minutes)",
		"Alert when Work is waiting and a runner pickup or Work tracker update is overdue. The default is 45 minutes.",
	],
	[
		"reportStaleAfterSeconds",
		"Runner heartbeat grace (seconds)",
		"Show runner status as unknown after this long without a fresh report. Default: 300.",
	],
	[
		"alarmIntervalMinutes",
		"Alarm check interval (minutes)",
		"Check at most this often, in multiples of two minutes. Recovery is checked on the same interval. Default: 2.",
	],
] as const;

const healthInput = (key: (typeof HEALTH_FIELDS)[number][0]) =>
	z
		.string()
		.refine(
			(value) =>
				value.trim() !== "" &&
				DispatcherHealthSettingsSchema.shape[key].safeParse(Number(value))
					.success,
			"Enter a whole number in the allowed range; intervals must be multiples of two.",
		);

const OrganizationProfileSchema = z.object({
	staleAfterMinutes: healthInput("staleAfterMinutes"),
	reportStaleAfterSeconds: healthInput("reportStaleAfterSeconds"),
	alarmIntervalMinutes: healthInput("alarmIntervalMinutes"),
	name: z.string().min(1, "Name is required").max(100),
	slug: z
		.string()
		.min(1, "Web address is required")
		.max(100)
		.regex(/^[a-z0-9-]+$/, "Use only lowercase letters, numbers, and hyphens"),
	description: z
		.string()
		.max(500, "Description must be 500 characters or less")
		.optional()
		.or(z.literal("")),
	website: z.string().url("Must be a valid URL").optional().or(z.literal("")),
	contactEmail: z
		.string()
		.email("Must be a valid email")
		.optional()
		.or(z.literal("")),
});

interface OrganizationProfileFormProps {
	organizationId: string;
	defaultValues: {
		name: string;
		slug: string;
		logoUrl?: string | null;
		description?: string | null;
		website?: string | null;
		contactEmail?: string | null;
		dispatcherHealth?: DispatcherHealthSettings;
	};
}

const emptyToUndefined = (value?: string | null) =>
	value?.trim() ? value.trim() : undefined;

const normalizeSlug = (value: string) => value.trim().toLowerCase();

export function OrganizationProfileForm({
	organizationId,
	defaultValues,
}: OrganizationProfileFormProps) {
	const queryClient = useQueryClient();
	const [saved, setSaved] = useState(false);

	/**
	 * The invalidation fix: detail + list projections + operational context.
	 * `router.invalidate()` is deliberately absent — the loader reads the same
	 * generated keys these invalidations refetch.
	 */
	const invalidateOrganization = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: osQuery.directory.key() }),
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.organizationDetail(),
			}),
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.organizationsOsMine(),
			}),
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.organizationsAllMine(),
			}),
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.operationalContext(),
			}),
		]);

	const updateOrganization = useMutation({
		mutationFn: (input: {
			organizationId: string;
			name: string;
			slug: string;
			description: string | null;
			metadata?: {
				website?: string;
				contactEmail?: string;
				dispatcherHealth?: DispatcherHealthSettings;
			};
		}) => osApi.organizations.update(input),
		onSuccess: async () => {
			await invalidateOrganization();
			setSaved(true);
		},
		onMutate: () => setSaved(false),
	});

	const health = resolveDispatcherHealthSettings(
		defaultValues.dispatcherHealth,
	);
	const form = useZodForm({
		schema: OrganizationProfileSchema,
		validateOn: "blur",
		defaultValues: {
			name: defaultValues.name ?? "",
			slug: defaultValues.slug ?? "",
			description: defaultValues.description ?? "",
			website: defaultValues.website ?? "",
			contactEmail: defaultValues.contactEmail ?? "",
			staleAfterMinutes: String(health.staleAfterMinutes),
			reportStaleAfterSeconds: String(health.reportStaleAfterSeconds),
			alarmIntervalMinutes: String(health.alarmIntervalMinutes),
		},
		onSubmit: async ({ value }) => {
			updateOrganization.mutate({
				organizationId,
				name: value.name.trim(),
				slug: normalizeSlug(value.slug),
				description: emptyToUndefined(value.description) ?? null,
				metadata: {
					website: emptyToUndefined(value.website),
					contactEmail: emptyToUndefined(value.contactEmail),
					dispatcherHealth: {
						...defaultValues.dispatcherHealth,
						staleAfterMinutes: Number(value.staleAfterMinutes),
						reportStaleAfterSeconds: Number(value.reportStaleAfterSeconds),
						alarmIntervalMinutes: Number(value.alarmIntervalMinutes),
					},
				},
			});
		},
	});

	return (
		<SettingsSection heading="Organization profile">
			<SettingsSectionContent>
				<SettingsForm
					className="w-full max-w-2xl"
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						form.handleSubmit();
					}}
				>
					<FormField
						form={form}
						name="name"
						label="Organization name"
						description="The display name for your organization."
					>
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								placeholder="Acme Inc."
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
							/>
						)}
					</FormField>

					<FormField
						form={form}
						name="slug"
						label="Web address"
						description="Changing this moves your organization to a new Tedix address."
					>
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								placeholder="acme-inc"
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
							/>
						)}
					</FormField>

					<div className="grid min-w-0 gap-2">
						<Text weight="medium">Logo</Text>
						<OrganizationLogoUpload
							organizationId={organizationId}
							currentImageUrl={defaultValues.logoUrl}
							fallbackText={defaultValues.name}
							onChanged={() => void invalidateOrganization()}
						/>
					</div>

					<Separator />

					<FormField
						form={form}
						name="description"
						label="Description"
						optional
						description="A brief description of your organization (max 500 characters)."
					>
						{(field, meta) => (
							<FormTextarea
								field={field}
								id={meta.id}
								placeholder="Describe your organization..."
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
							/>
						)}
					</FormField>

					<FormField
						form={form}
						name="website"
						label="Website"
						optional
						description="Your organization's website."
					>
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								placeholder="https://example.com"
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
							/>
						)}
					</FormField>

					<FormField
						form={form}
						name="contactEmail"
						label="Contact email"
						optional
						description="Primary contact email for your organization."
					>
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								type="email"
								placeholder="contact@example.com"
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
							/>
						)}
					</FormField>

					<Separator />
					<Collapsible>
						<CollapsibleDefaultTrigger>Runner alerts</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent keepMounted>
							<div className="grid gap-4 py-2">
								{HEALTH_FIELDS.map(([name, label, description]) => (
									<FormField
										key={name}
										form={form}
										name={name}
										label={label}
										description={description}
									>
										{(field, meta) => (
											<FormInput
												field={field}
												id={meta.id}
												type="number"
												min={name === "alarmIntervalMinutes" ? 2 : 1}
												max={
													name === "staleAfterMinutes"
														? 10080
														: name === "reportStaleAfterSeconds"
															? 604800
															: 1440
												}
												step={name === "alarmIntervalMinutes" ? 2 : 1}
												descriptionId={meta.descriptionId}
												errorId={meta.errorId}
											/>
										)}
									</FormField>
								))}
							</div>
						</CollapsibleDefaultContent>
					</Collapsible>

					{updateOrganization.isError ? (
						<Alert variant="destructive">
							<AlertTitle>The profile was not saved</AlertTitle>
							<AlertDescription>
								{errorMessage(
									updateOrganization.error,
									"Failed to update organization",
								)}
							</AlertDescription>
						</Alert>
					) : null}

					<div className="flex flex-wrap items-center gap-2">
						<Button
							loading={updateOrganization.isPending}
							type="submit"
							disabled={updateOrganization.isPending}
						>
							Save changes
						</Button>
						{saved && !updateOrganization.isPending ? (
							<Text as="span" tone="secondary">
								Saved
							</Text>
						) : null}
					</div>
				</SettingsForm>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
