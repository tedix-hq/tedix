/**
 * Admin › API keys create dialog: the form, the review step and the step-up
 * gated create call. The raw key is handed to `onCreated`, never stored here.
 */

import { useMutation } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-form";
import {
	API_KEY_SCOPE_GROUPS,
	API_KEY_SCOPE_METADATA,
	type ApiKeyScope,
	type ApiKeyScopeGroup,
	TENANT_DELEGABLE_API_KEY_SCOPES,
} from "@tedix/api-contract/schemas/organization-api-keys";
import { CalendarDots } from "@phosphor-icons/react";
import { useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import type { ApiKeyDraft } from "@/components/api-keys-webmcp-tools";
import {
	API_KEY_ENVIRONMENT_LABELS,
	apiKeyExpirationDateLabel,
	apiKeyExpirationDateToIso,
	apiKeyExpirationIsoToDate,
	CREATE_API_KEY_STEP_UP_INTENT,
	type CreateKeyDraft,
	DEFAULT_KEY_SCOPES,
	isRotationScheduleDays,
} from "@/components/admin-api-keys-model";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { DatePicker } from "@/components/kumo/date-picker";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { SelectItem } from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { TagInput } from "@/components/kumo/tag-input";
import { Text } from "@/components/kumo/text";
import { getAuthenticatedOsApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { useStepUpAuth } from "@/lib/step-up-auth";

const SCOPE_GROUP_LABELS: Record<ApiKeyScopeGroup, string> = {
	apps: "Apps",
	tedis: "Tedis",
	organization: "Organization",
	automation: "Automation",
};

const apiKeyFormSchema = z.object({
	name: z.string().trim().min(1, "Enter a key name."),
	description: z.string().trim(),
	environment: z.enum(["test", "live"]),
	scopes: z.array(z.custom<ApiKeyScope>()).min(1, "Select at least one scope."),
	expirationDate: z.date().optional(),
	ipAllowlist: z.array(z.string()),
	rotationScheduleDays: z
		.string()
		.trim()
		.refine(
			(value) => !value || isRotationScheduleDays(Number(value)),
			"Use a whole number of days, at least 1.",
		),
});

type ApiKeyFormValues = z.infer<typeof apiKeyFormSchema>;

function createKeyDraft(value: ApiKeyFormValues): CreateKeyDraft {
	const rotation = value.rotationScheduleDays.trim();
	return {
		name: value.name.trim(),
		description: value.description.trim() || undefined,
		environment: value.environment,
		scopes: value.scopes,
		expiresAt: apiKeyExpirationDateToIso(value.expirationDate),
		ipAllowlist: value.ipAllowlist,
		rotationScheduleDays: rotation ? Number(rotation) : undefined,
	};
}

export function CreateKeyDialog({
	descopeTenantId,
	organizationId,
	resume,
	initialDraft,
	onCreated,
	onCancel,
}: {
	descopeTenantId?: string;
	organizationId: string;
	resume: CreateKeyDraft | null;
	initialDraft: ApiKeyDraft | null;
	onCreated: (rawKey: string, name: string) => void;
	onCancel: () => void;
}) {
	const draft = resume ?? initialDraft;
	const [expirationPickerOpen, setExpirationPickerOpen] = useState(false);
	const [reviewing, setReviewing] = useState(false);
	const [stepUpFailure, setStepUpFailure] = useState<string | null>(null);
	const { requireStepUp, StepUpDialog } = useStepUpAuth({
		tenantId: descopeTenantId,
		description: "Creating an API key requires re-authentication to proceed.",
		localTitle: "Create this API key?",
		onFailure: (message) => setStepUpFailure(message),
		intentKey: CREATE_API_KEY_STEP_UP_INTENT,
		autoResume: resume !== null,
		onResume: (steppedUpToken) => {
			if (resume) mutation.mutate({ steppedUpToken, input: resume });
		},
	});

	const form = useZodForm({
		schema: apiKeyFormSchema,
		defaultValues: {
			name: draft?.name ?? "",
			description: draft?.description ?? "",
			environment: draft?.environment ?? "test",
			scopes: draft ? [...draft.scopes] : [...DEFAULT_KEY_SCOPES],
			expirationDate: apiKeyExpirationIsoToDate(resume?.expiresAt),
			ipAllowlist: resume ? [...resume.ipAllowlist] : ([] as string[]),
			rotationScheduleDays: resume?.rotationScheduleDays?.toString() ?? "",
		},
		validateOn: "submit",
		onSubmit: ({ value }) => {
			if (!reviewing) {
				setReviewing(true);
				return;
			}
			setStepUpFailure(null);
			const input = createKeyDraft(value);
			requireStepUp(
				(steppedUpToken) => mutation.mutate({ steppedUpToken, input }),
				input,
			);
		},
	});
	const values = useStore(form.store, (state) => state.values);

	const mutation = useMutation({
		mutationFn: ({
			steppedUpToken,
			input,
		}: {
			steppedUpToken: string;
			input: CreateKeyDraft;
		}) =>
			getAuthenticatedOsApi(steppedUpToken).organizations.createApiKey({
				organizationId,
				...input,
			}),
		onSuccess: (result) => onCreated(result.rawKey, result.apiKey.name),
	});

	return (
		<Dialog open onOpenChange={(open) => !open && onCancel()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Create API key</DialogTitle>
					<DialogDescription>
						The key will only be shown once. Store it securely.
					</DialogDescription>
				</DialogHeader>

				<div className="space-y-4">
					{reviewing ? (
						<Surface className="grid min-w-0 gap-3 p-4">
							<Text weight="medium">Review token summary</Text>
							<Text>Name: {values.name}</Text>
							<Text>
								Environment: {API_KEY_ENVIRONMENT_LABELS[values.environment]}
							</Text>
							<Text>
								Permissions:{" "}
								{values.scopes
									.map((scope) => API_KEY_SCOPE_METADATA[scope].label)
									.join(", ")}
							</Text>
							<Text>
								Expiration:{" "}
								{values.expirationDate
									? apiKeyExpirationDateLabel(values.expirationDate)
									: "None"}
							</Text>
							<Text>
								IP restrictions: {values.ipAllowlist.join(", ") || "None"}
							</Text>
							<Text>
								Rotation reminder:{" "}
								{values.rotationScheduleDays
									? `${values.rotationScheduleDays} days`
									: "None"}
							</Text>
						</Surface>
					) : (
						<>
							<div className="grid min-w-0 items-start gap-4 sm:grid-cols-2">
								<FormField form={form} name="name" label="Name">
									{(field, meta) => (
										<FormInput
											field={field}
											{...meta}
											placeholder="e.g. CI/CD Pipeline"
										/>
									)}
								</FormField>

								<FormField form={form} name="environment" label="Environment">
									{(field, meta) => (
										<FormSelect field={field} {...meta}>
											<SelectItem value="test">
												{API_KEY_ENVIRONMENT_LABELS.test}
											</SelectItem>
											<SelectItem value="live">
												{API_KEY_ENVIRONMENT_LABELS.live}
											</SelectItem>
										</FormSelect>
									)}
								</FormField>

								<FormField
									form={form}
									name="expirationDate"
									label="Expiration date"
									optional
								>
									{(_field, meta) => (
										<Popover
											open={expirationPickerOpen}
											onOpenChange={setExpirationPickerOpen}
										>
											<PopoverTrigger
												render={
													<Button
														aria-label="Expiration date"
														className="w-full justify-start"
														id={meta.id}
														icon={
															<CalendarDots aria-hidden className="size-4" />
														}
														variant="outline"
													/>
												}
											>
												{values.expirationDate
													? apiKeyExpirationDateLabel(values.expirationDate)
													: "No expiration"}
											</PopoverTrigger>
											<PopoverContent align="start" className="w-auto p-3">
												<DatePicker
													mode="single"
													selected={values.expirationDate}
													onChange={(date) => {
														form.setFieldValue("expirationDate", date);
														if (date) setExpirationPickerOpen(false);
													}}
												/>
											</PopoverContent>
										</Popover>
									)}
								</FormField>

								<FormField
									form={form}
									name="rotationScheduleDays"
									label="Rotation reminder (days)"
									optional
								>
									{(field, meta) => (
										<FormInput field={field} {...meta} min="1" type="number" />
									)}
								</FormField>
							</div>

							<TagInput
								label="Allowed IP ranges"
								description="Optional. Press Enter or use a comma to add a CIDR range."
								value={values.ipAllowlist}
								onValueChange={(ranges) =>
									form.setFieldValue("ipAllowlist", ranges)
								}
								placeholder="e.g. 192.0.2.10/32"
							/>

							<FormField
								form={form}
								name="description"
								label="Description"
								optional
							>
								{(field, meta) => (
									<FormInput
										field={field}
										{...meta}
										placeholder="What is this key for?"
									/>
								)}
							</FormField>

							<Checkbox.Group
								legend="Scopes"
								className="gap-2"
								controlFirst
								value={values.scopes}
								onValueChange={(scopes) =>
									form.setFieldValue("scopes", scopes as ApiKeyScope[])
								}
							>
								<Text role="label" tone="secondary">
									Grant only what this key needs. A key with no scope can call
									nothing.
								</Text>
								<Surface className="max-h-64 space-y-3 overflow-y-auto p-3">
									{API_KEY_SCOPE_GROUPS.map((group) => {
										const inGroup = TENANT_DELEGABLE_API_KEY_SCOPES.filter(
											(scope) => API_KEY_SCOPE_METADATA[scope].group === group,
										);
										if (inGroup.length === 0) return null;
										return (
											<fieldset key={group}>
												<Text
													as="legend"
													className="mb-1"
													role="caption"
													tone="secondary"
													weight="medium"
												>
													{SCOPE_GROUP_LABELS[group]}
												</Text>
												<div className="grid gap-1.5">
													{inGroup.map((scope) => {
														const meta = API_KEY_SCOPE_METADATA[scope];
														return (
															<Checkbox.Item
																key={scope}
																value={scope}
																appearance="card"
																className="p-2"
																label={meta.label}
																description={
																	meta.write ? (
																		<>
																			<Badge className="mr-2" variant="outline">
																				Write
																			</Badge>
																			{meta.description}
																		</>
																	) : (
																		meta.description
																	)
																}
															/>
														);
													})}
												</div>
											</fieldset>
										);
									})}
								</Surface>
							</Checkbox.Group>
						</>
					)}

					{mutation.isError || stepUpFailure ? (
						<Alert variant="destructive">
							<AlertTitle>The key was not created</AlertTitle>
							<AlertDescription>
								{stepUpFailure ??
									errorMessage(mutation.error, "Failed to create API key")}
							</AlertDescription>
						</Alert>
					) : null}
				</div>

				<DialogFooter>
					<Button
						onClick={() => (reviewing ? setReviewing(false) : onCancel())}
						variant="outline"
					>
						{reviewing ? "Edit token" : "Cancel"}
					</Button>
					<Button
						disabled={
							!values.name.trim() ||
							values.scopes.length === 0 ||
							mutation.isPending
						}
						onClick={() => {
							void form.handleSubmit();
						}}
					>
						{mutation.isPending
							? "Creating…"
							: reviewing
								? "Create token"
								: "Continue to summary"}
					</Button>
				</DialogFooter>
			</DialogContent>
			<StepUpDialog />
		</Dialog>
	);
}
