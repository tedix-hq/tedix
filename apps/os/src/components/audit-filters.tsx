import { SETTINGS_AUDIT_ACTIONS } from "@tedix/api-contract/schemas/audit-actions";
import { CaretDown } from "@phosphor-icons/react";
import { useId, useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { PageToolbar } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import {
	type AuditActorOption,
	auditFilterSummary,
} from "@/components/audit-labels";
import {
	AUDIT_ALL_RESOURCES,
	type AuditFilterValues,
	hasAuditFilters,
} from "@/lib/audit-search";

/**
 * The filter form beside the facet tabs: exact-match `action`,
 * `resourceType` and actor id (the server filters with `eq`, so values must
 * match the raw strings the trail records — the tabs, the suggestions and
 * each row's title attribute surface them), plus an inclusive date range.
 * Drafts are component state; only APPLIED values live in the URL, so the
 * parent re-keys this form on the applied values to keep drafts
 * back/forward-correct.
 */
export function AuditFilters({
	applied,
	actorOptions = [],
	onApply,
	onClear,
}: {
	applied: AuditFilterValues;
	actorOptions?: readonly AuditActorOption[];
	onApply: (filters: AuditFilterValues) => void;
	onClear: () => void;
}) {
	const hasApplied = hasAuditFilters(applied);
	const [mobileFiltersOpen, setMobileFiltersOpen] = useState(hasApplied);

	return (
		<>
			<Surface
				className="md:hidden"
				render={
					<Collapsible
						open={mobileFiltersOpen}
						onOpenChange={setMobileFiltersOpen}
					/>
				}
			>
				<CollapsibleTrigger className="w-full justify-between rounded-lg px-3 py-2">
					<span className="min-w-0">
						<span className="block font-medium text-kumo-default">Filters</span>
						<span className="block truncate text-kumo-subtle type-tedix-label">
							{auditFilterSummary(applied)}
						</span>
					</span>
					<CaretDown
						aria-hidden
						className={`size-4 shrink-0 transition-transform duration-tedix-standard motion-reduce:transition-none ${mobileFiltersOpen ? "rotate-180" : ""}`}
					/>
				</CollapsibleTrigger>
				<CollapsibleContent>
					<div className="border-kumo-line border-t p-3">
						<AuditFilterForm
							appearance="inline"
							applied={applied}
							actorOptions={actorOptions}
							onApply={onApply}
							onClear={onClear}
						/>
					</div>
				</CollapsibleContent>
			</Surface>
			<div className="hidden md:block">
				<AuditFilterForm
					appearance="inline"
					applied={applied}
					actorOptions={actorOptions}
					onApply={onApply}
					onClear={onClear}
				/>
			</div>
		</>
	);
}

const auditFilterFormSchema = z
	.object({
		action: z.string().trim(),
		resourceType: z.string().trim(),
		actorId: z.string().trim(),
		from: z.string(),
		to: z.string(),
	})
	.refine((value) => !value.from || !value.to || value.from <= value.to, {
		path: ["to"],
		message: "Choose a day on or after the start day.",
	});

export function AuditFilterForm({
	appearance,
	applied,
	actorOptions,
	onApply,
	onClear,
}: {
	appearance?: "bounded" | "inline";
	applied: AuditFilterValues;
	actorOptions: readonly AuditActorOption[];
	onApply: (filters: AuditFilterValues) => void;
	onClear: () => void;
}) {
	const actionListId = useId();
	const actorListId = useId();
	const form = useZodForm({
		schema: auditFilterFormSchema,
		defaultValues: {
			action: applied.action,
			resourceType:
				applied.resourceType === AUDIT_ALL_RESOURCES
					? ""
					: applied.resourceType,
			actorId: applied.actorId,
			from: applied.from,
			to: applied.to,
		},
		onSubmit: ({ value }) =>
			onApply({
				...value,
				resourceType: value.resourceType || AUDIT_ALL_RESOURCES,
			}),
	});

	return (
		<PageToolbar aria-label="Audit filters" appearance={appearance}>
			{/* Columns follow the toolbar's own width, not the window: inside the
			    Settings lane a 1440 px window leaves too little room for five. */}
			<div className="@container/audit-filters w-full">
				<form
					className="grid w-full gap-3 @xl/audit-filters:grid-cols-2 @3xl/audit-filters:grid-cols-3 @7xl/audit-filters:grid-cols-[repeat(5,minmax(0,1fr))_auto] @xl/audit-filters:items-end [&_input]:text-ellipsis"
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
				>
					<FormField form={form} name="action" label="Action">
						{(field, meta) => (
							<FormInput
								field={field}
								{...meta}
								placeholder="Choose or type an action"
								list={actionListId}
							/>
						)}
					</FormField>
					<datalist id={actionListId}>
						{Object.values(SETTINGS_AUDIT_ACTIONS).map((action) => (
							<option key={action} value={action} />
						))}
					</datalist>
					<FormField form={form} name="resourceType" label="Resource type">
						{(field, meta) => (
							<FormInput
								field={field}
								{...meta}
								placeholder="e.g. organization"
							/>
						)}
					</FormField>
					<FormField form={form} name="actorId" label="Actor">
						{(field, meta) => (
							<FormInput
								field={field}
								{...meta}
								placeholder="Choose someone or type an actor ID"
								list={actorListId}
								autoComplete="off"
							/>
						)}
					</FormField>
					<datalist id={actorListId}>
						{actorOptions.map((actor) => (
							<option key={actor.id} value={actor.id} label={actor.label} />
						))}
					</datalist>
					<FormField form={form} name="from" label="From">
						{(field, meta) => <FormInput field={field} {...meta} type="date" />}
					</FormField>
					<FormField form={form} name="to" label="To">
						{(field, meta) => <FormInput field={field} {...meta} type="date" />}
					</FormField>
					<div className="flex gap-2">
						<Button type="submit" size="sm" variant="secondary">
							Apply
						</Button>
						{hasAuditFilters(applied) ? (
							<Button type="button" size="sm" variant="ghost" onClick={onClear}>
								Clear
							</Button>
						) : null}
					</div>
				</form>
			</div>
		</PageToolbar>
	);
}
