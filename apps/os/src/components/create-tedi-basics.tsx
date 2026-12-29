/** Launch Tedi — name, instructions and advanced option fields. */

import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { FormField } from "@/components/kumo/forms/form-field";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { SelectItem } from "@/components/kumo/select";
import type { CreateTediForm } from "@/components/create-tedi-form";

const LANGUAGES = [
	{ value: "en", label: "English" },
	{ value: "de", label: "Deutsch" },
	{ value: "pl", label: "Polski" },
	{ value: "es", label: "Español" },
	{ value: "fr", label: "Français" },
];

const TIMEZONES = [
	"Europe/Berlin",
	"Europe/London",
	"Europe/Warsaw",
	"America/New_York",
	"America/Los_Angeles",
	"Asia/Tokyo",
	"UTC",
];

const TIMEZONE_OPTIONS = TIMEZONES.map((timezone) => ({
	value: timezone,
	label: timezone,
}));

export function CreateTediBasics({ form }: { form: CreateTediForm }) {
	return (
		<>
			<FormField
				form={form}
				name="name"
				label="Tedi name"
				description="Choose a name your team will recognize."
			>
				{(field, meta) => (
					<FormInput
						field={field}
						{...meta}
						required
						placeholder="Support tedi"
					/>
				)}
			</FormField>

			<FormField
				form={form}
				name="personality"
				label="Instructions"
				optional
				description="Tell your tedi what it should help with and how it should work."
			>
				{(field, meta) => (
					<FormTextarea
						field={field}
						{...meta}
						placeholder="Draft replies to support questions. Ask for details when a request is unclear."
						rows={5}
						maxLength={5000}
					/>
				)}
			</FormField>
		</>
	);
}

export function CreateTediAdvancedOptions({
	form,
	advanced,
	onAdvancedChange,
}: {
	form: CreateTediForm;
	advanced: boolean;
	onAdvancedChange: (advanced: boolean) => void;
}) {
	return (
		<Collapsible open={advanced} onOpenChange={onAdvancedChange}>
			<CollapsibleDefaultTrigger>Advanced options</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent className="pt-4">
				<div className="space-y-4">
					<FormField
						form={form}
						name="displayName"
						label="Display name"
						optional
						description="Optional friendly name shown throughout Tedix."
					>
						{(field, meta) => (
							<FormInput
								field={field}
								{...meta}
								placeholder="Optional friendly name"
							/>
						)}
					</FormField>
					<div className="grid gap-4 md:grid-cols-2">
						<FormField
							form={form}
							name="language"
							label="Language"
							description="Preferred response language."
						>
							{(field, meta) => (
								<FormSelect field={field} {...meta} items={LANGUAGES}>
									{LANGUAGES.map((language) => (
										<SelectItem key={language.value} value={language.value}>
											{language.label}
										</SelectItem>
									))}
								</FormSelect>
							)}
						</FormField>
						<FormField
							form={form}
							name="timezone"
							label="Timezone"
							description="Local-time context for schedules and coordination."
						>
							{(field, meta) => (
								<FormSelect field={field} {...meta} items={TIMEZONE_OPTIONS}>
									{TIMEZONE_OPTIONS.map((timezone) => (
										<SelectItem key={timezone.value} value={timezone.value}>
											{timezone.label}
										</SelectItem>
									))}
								</FormSelect>
							)}
						</FormField>
					</div>
				</div>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
