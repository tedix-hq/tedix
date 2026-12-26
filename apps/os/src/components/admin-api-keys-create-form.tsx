import { CalendarDots } from "@phosphor-icons/react";
import {
	API_KEY_SCOPE_GROUPS,
	API_KEY_SCOPE_METADATA,
	type ApiKeyScope,
	type ApiKeyScopeGroup,
	TENANT_DELEGABLE_API_KEY_SCOPES,
} from "@tedix/api-contract/schemas/organization-api-keys";
import * as z from "zod";
import {
	API_KEY_ENVIRONMENT_LABELS,
	apiKeyExpirationDateLabel,
	apiKeyExpirationDateToIso,
	apiKeyExpirationIsoToDate,
	type CreateKeyDraft,
	DEFAULT_KEY_SCOPES,
	isRotationScheduleDays,
} from "@/components/admin-api-keys-model";
import type { ApiKeyDraft } from "@/components/api-keys-webmcp-tools";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { DatePicker } from "@/components/kumo/date-picker";
import { FormField } from "@/components/kumo/forms/form-field";
import type { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { SelectItem } from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { TagInput } from "@/components/kumo/tag-input";
import { Text } from "@/components/kumo/text";

const SCOPE_GROUP_LABELS: Record<ApiKeyScopeGroup, string> = {
	apps: "Apps",
	tedis: "Tedis",
	organization: "Organization",
	automation: "Automation",
};

const scopeGroups = API_KEY_SCOPE_GROUPS.map((group) => ({
	group,
	scopes: TENANT_DELEGABLE_API_KEY_SCOPES.filter(
		(scope) => API_KEY_SCOPE_METADATA[scope].group === group,
	),
})).filter(({ scopes }) => scopes.length > 0);

export const apiKeyFormSchema = z.object({
	name: z.string().trim().min(1, "Enter a key name."),
	description: z.string().trim(),
	environment: z.enum(["test", "live"]),
	scopes: z
		.array(z.custom<ApiKeyScope>())
		.min(1, "Choose at least one permission."),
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
type ApiKeyForm = ReturnType<typeof useZodForm<typeof apiKeyFormSchema>>;

export function createKeyFormDefaults(
	resume: CreateKeyDraft | null,
	initialDraft: ApiKeyDraft | null,
): ApiKeyFormValues {
	const draft = resume ?? initialDraft;
	return {
		name: draft?.name ?? "",
		description: draft?.description ?? "",
		environment: draft?.environment ?? "test",
		scopes: draft ? [...draft.scopes] : [...DEFAULT_KEY_SCOPES],
		expirationDate: apiKeyExpirationIsoToDate(resume?.expiresAt),
		ipAllowlist: resume ? [...resume.ipAllowlist] : [],
		rotationScheduleDays: resume?.rotationScheduleDays?.toString() ?? "",
	};
}

export function createKeyDraft(value: ApiKeyFormValues): CreateKeyDraft {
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

export function CreateKeySummary({ values }: { values: ApiKeyFormValues }) {
	return (
		<Surface className="grid min-w-0 gap-3 p-4">
			<Text weight="medium">Review token summary</Text>
			<Text>Name: {values.name}</Text>
			<Text>Environment: {API_KEY_ENVIRONMENT_LABELS[values.environment]}</Text>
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
			<Text>IP restrictions: {values.ipAllowlist.join(", ") || "None"}</Text>
			<Text>
				Rotation reminder:{" "}
				{values.rotationScheduleDays
					? `${values.rotationScheduleDays} days`
					: "None"}
			</Text>
		</Surface>
	);
}

export function CreateKeyFields({
	form,
	values,
	expirationPickerOpen,
	onExpirationPickerOpenChange,
}: {
	form: ApiKeyForm;
	values: ApiKeyFormValues;
	expirationPickerOpen: boolean;
	onExpirationPickerOpenChange: (open: boolean) => void;
}) {
	return (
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
							onOpenChange={onExpirationPickerOpenChange}
						>
							<PopoverTrigger
								render={
									<Button
										aria-label="Expiration date"
										className="w-full justify-start"
										id={meta.id}
										icon={<CalendarDots aria-hidden className="size-4" />}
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
										if (date) onExpirationPickerOpenChange(false);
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
				onValueChange={(ranges) => form.setFieldValue("ipAllowlist", ranges)}
				placeholder="e.g. 192.0.2.10/32"
			/>

			<FormField form={form} name="description" label="Description" optional>
				{(field, meta) => (
					<FormInput
						field={field}
						{...meta}
						placeholder="What is this key for?"
					/>
				)}
			</FormField>

			<CreateKeyScopeFields
				scopes={values.scopes}
				onChange={(scopes) => form.setFieldValue("scopes", scopes)}
			/>
		</>
	);
}

function CreateKeyScopeFields({
	scopes,
	onChange,
}: {
	scopes: ApiKeyScope[];
	onChange: (scopes: ApiKeyScope[]) => void;
}) {
	return (
		<Checkbox.Group
			legend="Permissions"
			className="gap-2"
			controlFirst
			value={scopes}
			onValueChange={(values) => onChange(values as ApiKeyScope[])}
		>
			<Text role="label" tone="secondary">
				Choose only the permissions this key needs. Without them, the key can’t
				do anything.
			</Text>
			<Surface className="max-h-64 space-y-3 overflow-y-auto p-3">
				{scopeGroups.map(({ group, scopes }) => (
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
							{scopes.map((scope) => {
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
				))}
			</Surface>
		</Checkbox.Group>
	);
}
