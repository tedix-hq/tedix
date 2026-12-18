import { useStore } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Card, CardContent } from "@/components/kumo/card";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { CopyableId } from "@/components/kumo/page-shell";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { SelectItem } from "@/components/kumo/select";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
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
import { formatNumber, formatUsdMicros, sentenceCase } from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	workBudgetEnvelopesQueryOptions,
	workSchedulerQueryOptions,
} from "@/lib/query-options/work-operations";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	MutationError,
	PageControls,
	useCursorPaging,
} from "./work-operations-shared";

const microsToAmount = (micros: number) => String(micros / 1_000_000);

const creditAmount = (micros: number) =>
	formatNumber(micros / 1_000_000, { maximumFractionDigits: 1 });

/** Amounts are typed in dollars or credits and stored as millionths. */
const amountPattern = /^\d+(\.\d{1,6})?$/;
const toMicros = (value: string) => Math.round(Number(value) * 1_000_000);

const budgetSchema = z
	.object({
		scopeType: z.enum(["organization", "project", "case", "work_item"]),
		scopeId: z.string().trim(),
		currency: z.enum(["USD", "credits"]),
		mode: z.enum(["alert", "stop"]),
		enabled: z.boolean(),
		limitUsd: z.string().trim(),
		reservationUsd: z.string().trim(),
	})
	.superRefine((value, ctx) => {
		if (value.scopeType !== "organization" && !value.scopeId)
			ctx.addIssue({
				code: "custom",
				message: "Choose what the budget applies to.",
				path: ["scopeId"],
			});
		const message =
			value.currency === "credits"
				? "Enter an amount in credits, like 500 or 12.5."
				: "Enter an amount in dollars, like 25 or 12.50.";
		if (!amountPattern.test(value.limitUsd))
			ctx.addIssue({ code: "custom", message, path: ["limitUsd"] });
		if (value.currency === "USD") {
			if (!amountPattern.test(value.reservationUsd))
				ctx.addIssue({ code: "custom", message, path: ["reservationUsd"] });
			else if (
				amountPattern.test(value.limitUsd) &&
				toMicros(value.reservationUsd) > toMicros(value.limitUsd)
			)
				ctx.addIssue({
					code: "custom",
					message: "The amount set aside cannot be more than the limit.",
					path: ["reservationUsd"],
				});
		}
	})
	.transform((value) => ({
		...value,
		limitMicros: toMicros(value.limitUsd),
		reservationMicros:
			value.currency === "credits" ? 0 : toMicros(value.reservationUsd),
	}));

function BudgetScopeLink({
	scopeType,
	scopeId,
	scopeName,
}: {
	scopeType: string;
	scopeId: string;
	scopeName?: string;
}) {
	const work = useQuery({
		...workItemDetailQueryOptions(scopeId),
		enabled: scopeType === "work_item",
		retry: false,
	});
	if (scopeType === "work_item")
		return (
			<Link variant="record" href={`/work/items/${scopeId}`}>
				{work.data?.workItem.title || "Work Item"}
			</Link>
		);
	const href =
		scopeType === "project"
			? `/work/projects/${scopeId}`
			: scopeType === "case"
				? `/work/cases/${scopeId}`
				: undefined;
	if (!href) return <span>{scopeName || sentenceCase(scopeType)}</span>;
	const scope = scopeType === "project" ? "project" : "work group";
	return (
		<div className="grid justify-items-start">
			<Link variant="record" href={href}>
				{scopeName || `${sentenceCase(scope)} name not listed`}
			</Link>
			{!scopeName ? <CopyableId value={scopeId} label={`${scope} ID`} /> : null}
		</div>
	);
}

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
								{visible.map(
									({ envelope, committedMicros, availableMicros }) => (
										<li
											className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-3"
											key={envelope.id}
										>
											<div className="grid min-w-0 gap-1 break-words">
												<strong>
													<BudgetScopeLink
														scopeType={envelope.scopeType}
														scopeId={envelope.scopeId}
														scopeName={scopeName(
															envelope.scopeType,
															envelope.scopeId,
														)}
													/>
												</strong>
												<div className="flex flex-wrap items-center gap-2">
													{envelope.enabled ? null : (
														<Badge variant="outline">Off</Badge>
													)}
													<Badge
														variant={availableMicros <= 0 ? "error" : "outline"}
													>
														{availableMicros > 0
															? "Available"
															: envelope.mode === "alert"
																? "Over limit"
																: "Used up"}
													</Badge>
													<Text as="span" role="label" tone="secondary">
														{envelope.currency === "credits"
															? `${creditAmount(committedMicros)} of ${creditAmount(envelope.limitMicros)} credits spent`
															: `${formatUsdMicros(committedMicros)} spent · ${formatUsdMicros(availableMicros)} left`}
													</Text>
												</div>
												{envelope.currency === "credits" ? (
													<Text as="p" role="caption" tone="secondary">
														{envelope.mode === "alert"
															? "Owners are told at 80% and 100%; spending continues past the limit."
															: "Tool runs and model calls stop at the limit; owners are told at 80% and asked to raise it at 100%."}
													</Text>
												) : null}
											</div>
											{canEdit && envelope.scopeType !== "objective" ? (
												<Button
													size="sm"
													variant="outline"
													onClick={() => {
														form.setFieldValue(
															"scopeType",
															// Objective budgets are not editable here.
															envelope.scopeType as Exclude<
																typeof envelope.scopeType,
																"objective"
															>,
														);
														form.setFieldValue("scopeId", envelope.scopeId);
														form.setFieldValue("currency", envelope.currency);
														form.setFieldValue("mode", envelope.mode);
														form.setFieldValue("enabled", envelope.enabled);
														form.setFieldValue(
															"limitUsd",
															microsToAmount(envelope.limitMicros),
														);
														form.setFieldValue(
															"reservationUsd",
															microsToAmount(envelope.reservationMicros),
														);
														setVersion(envelope.version);
														setFormOpen(true);
													}}
												>
													Edit
												</Button>
											) : null}
										</li>
									),
								)}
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
