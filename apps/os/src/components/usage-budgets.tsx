import { useStore } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { Button } from "@/components/kumo/button";
import { Card, CardContent } from "@/components/kumo/card";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { SelectItem } from "@/components/kumo/select";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import {
	budgetSchema,
	microsToAmount,
} from "@/components/usage-budget-form-schema";
import { type BudgetEnvelope, BudgetRow } from "@/components/usage-budget-row";
import { BudgetScopeLink } from "@/components/usage-budget-scope-link";
import {
	FormPicker,
	useEpicOptions,
	useProjectOptions,
	useWorkItemOptions,
} from "@/components/work-form-pickers";
import {
	WorkEmpty,
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	workBudgetEnvelopesQueryOptions,
	workSchedulerQueryOptions,
} from "@/lib/query-options/work-operations";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	MutationError,
	PageControls,
	useCursorPaging,
} from "./work-operations-shared";

/**
 * The Usage page's spending section: each budget, what it has spent and what
 * is left. Owners add or change a budget here.
 */
export function UsageBudgets() {
	const client = useQueryClient();
	const paging = useCursorPaging<string>();
	const budgets = useQuery(workBudgetEnvelopesQueryOptions(paging.cursor));
	const [filter, setFilter] = useState<"all" | "over">("all");
	const visible = (budgets.data?.data ?? []).filter(
		(row) => filter === "all" || row.availableMicros <= 0,
	);
	const operational = useOsOperationalContext();
	const organizationId = operational.data?.organization?.id ?? "";
	const authority = operational.data?.authority;
	// The server allows only owners and admins to write budgets.
	const canEdit = authority?.role === "owner" || authority?.role === "admin";
	const [version, setVersion] = useState<number | undefined>();
	const [formOpen, setFormOpen] = useState(false);
	const save = useMutation({
		mutationFn: (value: z.output<typeof budgetSchema>) =>
			osApi.workItems.putBudgetEnvelope({
				scopeType: value.scopeType,
				scopeId:
					value.scopeType === "organization" ? organizationId : value.scopeId,
				currency: value.currency,
				mode: value.mode,
				enabled: value.enabled,
				limitMicros: value.limitMicros,
				reservationMicros: value.reservationMicros,
				...(version ? { expectedVersion: version } : {}),
			}),
		onSuccess: async () => {
			form.reset();
			setVersion(undefined);
			setFormOpen(false);
			paging.reset();
			await Promise.all([
				client.invalidateQueries({
					queryKey: osQueryKeys.workBudgetEnvelopes(),
				}),
				client.invalidateQueries({
					queryKey: workSchedulerQueryOptions().queryKey,
				}),
			]);
		},
	});
	const form = useZodForm({
		schema: budgetSchema,
		defaultValues: {
			scopeType: "organization",
			scopeId: "",
			currency: "USD",
			mode: "alert",
			enabled: true,
			limitUsd: "0",
			reservationUsd: "0",
		},
		validateOn: "submit",
		onSubmit: ({ value }) => save.mutate(value),
	});
	const closeForm = () => {
		form.reset();
		setVersion(undefined);
		save.reset();
		setFormOpen(false);
	};
	const scopeType = useStore(form.store, (state) => state.values.scopeType);
	const currency = useStore(form.store, (state) => state.values.currency);
	const unit = currency === "credits" ? "credits" : "US dollars";
	useEffect(() => {
		if (!version) form.setFieldValue("scopeId", "");
	}, [scopeType, version, form]);
	const workItemPicker = useWorkItemOptions();
	const epicOptions = useEpicOptions();
	const projectOptions = useProjectOptions();
	const scopePicker =
		scopeType === "project"
			? projectOptions
			: scopeType === "case"
				? epicOptions
				: workItemPicker;
	const scopeName = (type: string, id: string) =>
		(type === "project"
			? projectOptions.options
			: type === "case"
				? epicOptions.options
				: []
		).find((option) => option.value === id)?.label;
	const editBudget = (envelope: BudgetEnvelope) => {
		form.setFieldValue(
			"scopeType",
			// Objective budgets are not editable here.
			envelope.scopeType as Exclude<typeof envelope.scopeType, "objective">,
		);
		form.setFieldValue("scopeId", envelope.scopeId);
		form.setFieldValue("currency", envelope.currency);
		form.setFieldValue("mode", envelope.mode);
		form.setFieldValue("enabled", envelope.enabled);
		form.setFieldValue("limitUsd", microsToAmount(envelope.limitMicros));
		form.setFieldValue(
			"reservationUsd",
			microsToAmount(envelope.reservationMicros),
		);
		setVersion(envelope.version);
		setFormOpen(true);
	};
	return (
		<PageSection id="budgets" aria-labelledby="usage-budgets-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="usage-budgets-title">Budgets</SectionTitle>
					<SectionDescription>
						What each budget has spent and how much is left.
					</SectionDescription>
				</SectionHeading>
				<SectionActions>
					<SegmentedControl
						ariaLabel="Show budgets"
						compact
						value={filter}
						onValueChange={setFilter}
						options={[
							{ value: "all", label: "All" },
							{ value: "over", label: "Used up" },
						]}
					/>
					<Button
						size="sm"
						variant="outline"
						aria-expanded={formOpen}
						aria-describedby={
							authority && !canEdit ? "usage-budgets-owner-only" : undefined
						}
						disabled={!canEdit}
						onClick={() => {
							if (formOpen) closeForm();
							else setFormOpen(true);
						}}
					>
						{formOpen ? "Cancel" : "Add a budget"}
					</Button>
				</SectionActions>
			</SectionHeader>
			{authority && !canEdit ? (
				<Text
					as="p"
					id="usage-budgets-owner-only"
					role="caption"
					tone="secondary"
				>
					Only owners and admins can add or change budgets.
				</Text>
			) : null}
			{formOpen ? (
				<ResponsiveFormSurface
					title={version ? "Edit budget" : "Add a budget"}
					description="Choose what to limit and what to do when spending reaches that limit."
					contentClassName="md:max-w-xl"
					mobileOpen={formOpen}
					onMobileOpenChange={(open) => {
						if (open) setFormOpen(true);
						else closeForm();
					}}
				>
					<form
						className="grid gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							void form.handleSubmit();
						}}
					>
						<FormField form={form} name="scopeType" label="Applies to">
							{(field, meta) => (
								<FormSelect field={field} {...meta} disabled={Boolean(version)}>
									<SelectItem value="organization">Organization</SelectItem>
									<SelectItem value="project">Project</SelectItem>
									<SelectItem value="case">Work group</SelectItem>
									<SelectItem value="work_item">Work Item</SelectItem>
								</FormSelect>
							)}
						</FormField>
						{scopeType !== "organization" ? (
							<FormField
								form={form}
								name="scopeId"
								label={
									scopeType === "project"
										? "Project"
										: scopeType === "case"
											? "Work group"
											: "Work Item"
								}
							>
								{(field) =>
									version ? (
										<BudgetScopeLink
											scopeType={scopeType}
											scopeId={field.state.value as string}
											scopeName={scopeName(
												scopeType,
												field.state.value as string,
											)}
										/>
									) : (
										<FormPicker
											key={scopeType}
											field={field}
											label="Choose one"
											options={scopePicker.options}
											status={scopePicker.status}
											onRetry={scopePicker.retry}
											onSearch={
												scopeType === "work_item"
													? workItemPicker.onSearch
													: undefined
											}
										/>
									)
								}
							</FormField>
						) : null}
						<FormField
							form={form}
							name="limitUsd"
							label={`Spending limit (${unit})`}
						>
							{(field, meta) => (
								<FormInput field={field} {...meta} inputMode="decimal" />
							)}
						</FormField>
						{currency === "USD" ? (
							<FormField
								form={form}
								name="reservationUsd"
								label="Amount set aside (US dollars)"
							>
								{(field, meta) => (
									<FormInput field={field} {...meta} inputMode="decimal" />
								)}
							</FormField>
						) : null}
						<FormField form={form} name="mode" label="At the limit">
							{(field, meta) => (
								<FormSelect field={field} {...meta}>
									<SelectItem value="alert">
										Keep going and tell owners
									</SelectItem>
									<SelectItem value="stop">Stop work at the limit</SelectItem>
								</FormSelect>
							)}
						</FormField>
						{version ? (
							<form.Field name="enabled">
								{(field) => (
									<Switch
										label="Budget is on"
										checked={field.state.value}
										onCheckedChange={(on) => field.handleChange(on)}
									/>
								)}
							</form.Field>
						) : null}
						<MutationError error={save.error} />
						<Button
							className="justify-self-start"
							type="submit"
							disabled={save.isPending}
						>
							{version ? "Save budget" : "Add budget"}
						</Button>
					</form>
				</ResponsiveFormSurface>
			) : null}
			{budgets.isPending ? (
				<WorkListSkeleton label="Loading budgets" />
			) : budgets.isError ? (
				<WorkReadFailure
					title="Budgets unavailable"
					error={budgets.error}
					onRetry={() => budgets.refetch({ cancelRefetch: false })}
					retrying={budgets.isFetching}
				/>
			) : (
				<Card>
					<CardContent>
						{visible.length ? (
							<Collection appearance="inline">
								{visible.map((budget) => (
									<BudgetRow
										key={budget.envelope.id}
										budget={budget}
										scopeName={scopeName(
											budget.envelope.scopeType,
											budget.envelope.scopeId,
										)}
										onEdit={canEdit ? editBudget : undefined}
									/>
								))}
							</Collection>
						) : (
							<WorkEmpty
								title={
									filter === "over" ? "No budget is used up" : "No budgets"
								}
								description={
									filter === "over"
										? "No budget on this page is used up. Use Next page to check more."
										: "Choose Add a budget to set a spending limit."
								}
							/>
						)}
						<PageControls
							label="budgets"
							hasPrevious={paging.hasPrevious}
							hasNext={Boolean(budgets.data.nextCursor)}
							onPrevious={paging.reset}
							onBack={paging.previous}
							onNext={() => {
								if (budgets.data.nextCursor)
									paging.next(budgets.data.nextCursor);
							}}
						/>
					</CardContent>
				</Card>
			)}
		</PageSection>
	);
}
