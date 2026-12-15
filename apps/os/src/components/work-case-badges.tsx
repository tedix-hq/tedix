import { FormInput } from "@/components/forms/form-input";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { DateOnlyPicker } from "@/components/kumo/date-picker";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { absoluteDate, absoluteTime } from "@/lib/time";
import * as z from "zod";
import {
	CASE_STAGES,
	WORK_STREAM_STAGE_LABELS,
} from "@/components/work-cases-pages";

function stageVariant(stage: (typeof CASE_STAGES)[number]) {
	if (stage === "closed") return "outline" as const;
	if (stage === "executing") return "success" as const;
	return "secondary" as const;
}

export function StageBadge({
	stage,
	className,
}: {
	stage: (typeof CASE_STAGES)[number];
	className?: string;
}) {
	return (
		<Badge variant={stageVariant(stage)} className={className}>
			{WORK_STREAM_STAGE_LABELS[stage]}
		</Badge>
	);
}

export function DueDate({ at }: { at: string }) {
	return (
		<time dateTime={at} title={absoluteTime(at)}>
			Due {absoluteDate(at)}
		</time>
	);
}

const deliveryFormSchema = z.object({
	targetDate: z.string().trim(),
	proofRef: z
		.string()
		.trim()
		.max(2_000, "Keep the proof under 2,000 characters."),
});

type EpicDelivery = {
	targetResolutionAt: string | null;
	proofRef: string | null;
};

/** An epic is the dated checkpoint: who answers for it, when, and the proof. */
export function EpicDelivery({
	record,
	isPending,
	onSave,
}: {
	record: EpicDelivery;
	isPending: boolean;
	onSave: (value: {
		targetResolutionAt: string | null;
		proofRef: string | null;
	}) => void;
}) {
	const form = useZodForm({
		schema: deliveryFormSchema,
		defaultValues: {
			targetDate: record.targetResolutionAt?.slice(0, 10) ?? "",
			proofRef: record.proofRef ?? "",
		},
		validateOn: "submit",
		onSubmit: ({ value }) =>
			onSave({
				// Keep the stored time when the day did not change.
				targetResolutionAt: !value.targetDate
					? null
					: record.targetResolutionAt?.startsWith(value.targetDate)
						? record.targetResolutionAt
						: `${value.targetDate}T00:00:00.000Z`,
				proofRef: value.proofRef || null,
			}),
	});
	return (
		<PageSection data-epic-delivery>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Delivery</SectionTitle>
					<SectionDescription>
						When this work group is due and where its result can be checked.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<form
				className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] sm:items-end"
				data-epic-delivery-form
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					void form.handleSubmit();
				}}
			>
				<FormField form={form} name="targetDate" label="Target date" optional>
					{(field, meta) => (
						<DateOnlyPicker
							id={meta.id}
							aria-label="Target date"
							aria-invalid={meta.invalid}
							aria-describedby={meta.errorId ?? meta.descriptionId}
							value={field.state.value}
							onChange={field.handleChange}
							onBlur={field.handleBlur}
						/>
					)}
				</FormField>
				<FormField
					form={form}
					name="proofRef"
					label="Delivery evidence"
					optional
				>
					{(field, meta) => (
						<FormInput
							field={field}
							{...meta}
							placeholder="Link or reference to the result"
						/>
					)}
				</FormField>
				<Button type="submit" disabled={isPending}>
					{isPending ? "Saving…" : "Save"}
				</Button>
			</form>
		</PageSection>
	);
}
