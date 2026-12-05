import {
	WorkPageHeader,
	WorkListSkeleton,
	WorkReadFailure,
	WorkEmpty,
} from "@/components/work-surface-primitives";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-form";
import { useEffect, useState } from "react";
import * as z from "zod";
import {
	FormPicker,
	useEpicOptions,
	useProjectOptions,
	useWorkItemOptions,
} from "@/components/work-form-pickers";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Card, CardContent } from "@/components/kumo/card";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Link } from "@/components/kumo/link";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import {
	Collection,
	Page,
	PageGrid,
	PageSection,
	PageToolbar,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { SelectItem } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import {
	sentenceCase,
	formatNumber,
	formatUsdMicros,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import {
	workBudgetEnvelopesQueryOptions,
	workFleetQueryOptions,
	workItemDetailQueryOptions,
	osQueryKeys,
	workResourcePoolsQueryOptions,
	workSchedulerQueryOptions,
} from "@/lib/os-query-options";
import {
	namedWorkPrincipal,
	useWorkPrincipalNames,
	MutationError,
	useCursorPaging,
	PageControls,
} from "./work-operations-shared";

const positiveIntegerString = z
	.string()
	.regex(/^\d+$/, "Enter a whole number.")
	.transform(Number)
	.refine((value) => value >= 1, "Value must be at least 1.");

/** Dollars typed by a person, stored as millionths of a dollar. */
const usdToMicros = z
	.string()
	.trim()
	.regex(/^\d+(\.\d{1,6})?$/, "Enter an amount in dollars, like 25 or 12.50.")
	.transform((value) => Math.round(Number(value) * 1_000_000));

const microsToUsd = (micros: number) => String(micros / 1_000_000);

const creditAmount = (micros: number) =>
	formatNumber(micros / 1_000_000, { maximumFractionDigits: 1 });

const resourcePoolSchema = z.object({
	resourceKey: z.string().trim().min(1, "Enter a resource key."),
	allocationMode: z.enum(["exclusive", "capacity"]),
	capacity: positiveIntegerString,
});

const budgetEnvelopeSchema = z
	.object({
		scopeType: z.enum(["organization", "project", "case", "work_item"]),
		scopeId: z.string().trim(),
		limitUsd: usdToMicros,
		reservationUsd: usdToMicros,
	})
	.refine((value) => value.scopeType === "organization" || value.scopeId, {
		message: "Choose what the budget applies to.",
		path: ["scopeId"],
	})
	.refine((value) => value.reservationUsd <= value.limitUsd, {
		message: "The amount held back cannot exceed the limit.",
		path: ["reservationUsd"],
	});

export function BudgetScopeLink({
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
				{work.data?.workItem.title || "Work item"}
			</Link>
		);
	const href =
		scopeType === "project"
			? `/work/projects/${scopeId}`
			: scopeType === "case"
				? `/work/cases/${scopeId}`
				: undefined;
	const label =
		scopeName ||
		(scopeType === "project"
			? "Unknown project"
			: scopeType === "case"
				? "Unknown work group"
				: sentenceCase(scopeType));
	return href ? (
		<Link variant="record" href={href}>
			{label}
		</Link>
	) : (
		<span>{label}</span>
	);
}

interface ResourceHolder {
	attemptId: string;
	workItemId: string;
	workTitle: string;
	executorType: string;
	executorId: string | null;
	externalSessionKey: string | null;
	quantity: number;
	expiresAt: string;
}

export function ResourceHolders({
	details,
	names,
	activeReserved,
}: {
	details: { holders?: ResourceHolder[]; holdersTruncated?: boolean };
	names: ReadonlyMap<string, string>;
	activeReserved: number;
}) {
	useOsFormattingPreferences();
	if (!details.holders)
		return (
			<Text as="p" role="label" tone="secondary">
				{activeReserved
					? "Could not load who is using this. Reload the page before you plan around it."
					: "Nobody is using this right now."}
			</Text>
		);
	return (
		<div className="mt-2 grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1">
			{details.holders.map((holder) => (
				<Text
					as="p"
					role="body"
					className="min-w-0 max-w-full break-words [overflow-wrap:anywhere]"
					key={holder.attemptId}
				>
					<Link
						variant="record"
						className="max-w-full [overflow-wrap:anywhere]"
						href={`/work/items/${holder.workItemId}`}
					>
						{holder.workTitle}
					</Link>
					{" · "}
					<span title={holder.executorId ?? undefined}>
						{holder.executorId
							? namedWorkPrincipal(
									holder.executorType,
									holder.executorId,
									names,
								)
							: "Name unavailable"}
					</span>
					{" · "}
					{holder.quantity} in use · held until{" "}
					<time
						dateTime={holder.expiresAt}
						title={absoluteTime(holder.expiresAt)}
					>
						{absoluteTime(holder.expiresAt)}
					</time>
					{holder.externalSessionKey ? (
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="[overflow-wrap:anywhere]"
						>
							{" "}
							· Agent session
						</Text>
					) : null}
				</Text>
			))}
			{!details.holders.length && activeReserved > 0 ? (
				<Text as="p" role="label" tone="secondary">
					In use, but the Work Item using it could not be found.
				</Text>
			) : null}
			{details.holdersTruncated ? (
				<Text as="p" role="label" tone="secondary">
					More Work Items are using this than are listed here.
				</Text>
			) : null}
			<Text as="p" role="label" tone="secondary">
				{activeReserved
					? "To use this too, open the Work Item above and coordinate, or wait until it is free and start your work again."
					: "Nobody is using this right now."}
			</Text>
		</div>
	);
}

export function WorkCapacityPage({
	resourceKey,
	saturatedOnly = false,
	view = "resources",
	exhaustedOnly = false,
}: {
	resourceKey?: string;
	saturatedOnly?: boolean;
	view?: "resources" | "budgets";
	exhaustedOnly?: boolean;
} = {}) {
	const client = useQueryClient();
	const poolPaging = useCursorPaging<string>();
	const budgetPaging = useCursorPaging<string>();
	const poolOptions = workResourcePoolsQueryOptions(
		poolPaging.cursor,
		resourceKey,
		saturatedOnly,
	);
	const budgetOptions = workBudgetEnvelopesQueryOptions(budgetPaging.cursor);
	const pools = useQuery(poolOptions);
	const names = useWorkPrincipalNames(pools.data?.data[0]?.pool.orgId);
	useEffect(() => poolPaging.reset(), [resourceKey, saturatedOnly]);
	const budgets = useQuery(budgetOptions);
	const visibleBudgets = (budgets.data?.data ?? []).filter(
		(row) => !exhaustedOnly || row.availableMicros <= 0,
	);
	const operational = useOsOperationalContext();
	const organizationId = operational.data?.organization?.id ?? "";
	const [poolVersion, setPoolVersion] = useState<number | undefined>();
	const [budgetVersion, setBudgetVersion] = useState<number | undefined>();
	const [poolFormOpen, setPoolFormOpen] = useState(false);
	const [budgetFormOpen, setBudgetFormOpen] = useState(false);
	const factoryInvalidations = () => [
		client.invalidateQueries({
			queryKey: workSchedulerQueryOptions().queryKey,
		}),
		client.invalidateQueries({ queryKey: workFleetQueryOptions().queryKey }),
	];
	const refreshPools = () =>
		Promise.all([
			client.invalidateQueries({ queryKey: osQueryKeys.workResourcePools() }),
			...factoryInvalidations(),
		]);
	const refreshBudgets = () =>
		Promise.all([
			client.invalidateQueries({ queryKey: osQueryKeys.workBudgetEnvelopes() }),
			...factoryInvalidations(),
		]);
	const putPool = useMutation({
		mutationFn: (value: z.output<typeof resourcePoolSchema>) =>
			osApi.workItems.putResourcePool({
				resourceKey: value.resourceKey,
				allocationMode: value.allocationMode,
				capacity: value.capacity,
				...(poolVersion ? { expectedVersion: poolVersion } : {}),
			}),
		onSuccess: async () => {
			poolForm.reset();
			setPoolVersion(undefined);
			setPoolFormOpen(false);
			poolPaging.reset();
			await refreshPools();
		},
	});
	const poolForm = useZodForm({
		schema: resourcePoolSchema,
		defaultValues: {
			resourceKey: "",
			allocationMode: "capacity",
			capacity: "1",
		},
		validateOn: "submit",
		onSubmit: ({ value }) => putPool.mutate(value),
	});
	const putBudget = useMutation({
		mutationFn: (value: z.output<typeof budgetEnvelopeSchema>) =>
			osApi.workItems.putBudgetEnvelope({
				scopeType: value.scopeType,
				scopeId:
					value.scopeType === "organization" ? organizationId : value.scopeId,
				limitMicros: value.limitUsd,
				reservationMicros: value.reservationUsd,
				...(budgetVersion ? { expectedVersion: budgetVersion } : {}),
			}),
		onSuccess: async () => {
			budgetForm.reset();
			setBudgetVersion(undefined);
			setBudgetFormOpen(false);
			budgetPaging.reset();
			await refreshBudgets();
		},
	});
	const budgetForm = useZodForm({
		schema: budgetEnvelopeSchema,
		defaultValues: {
			scopeType: "organization",
			scopeId: "",
			limitUsd: "0",
			reservationUsd: "0",
		},
		validateOn: "submit",
		onSubmit: ({ value }) => putBudget.mutate(value),
	});
	const budgetScopeType = useStore(
		budgetForm.store,
		(state) => state.values.scopeType,
	);
	useEffect(() => {
		if (!budgetVersion) budgetForm.setFieldValue("scopeId", "");
	}, [budgetScopeType, budgetVersion, budgetForm]);
	const workItemPicker = useWorkItemOptions();
	const epicOptions = useEpicOptions();
	const projectOptions = useProjectOptions();
	const budgetScopeName = (type: string, id: string) =>
		(type === "project"
			? projectOptions
			: type === "case"
				? epicOptions
				: []
		).find((option) => option.value === id)?.label;
	const settingsOpen = poolFormOpen || budgetFormOpen;
	return (
		<Page width="full">
			<WorkPageHeader
				title={view === "budgets" ? "Budgets" : "Resources"}
				description={
					view === "budgets"
						? "Spending and remaining allowance for work in your organization."
						: "See what Work Items share and how much capacity is free."
				}
				action={
					<Button
						size="sm"
						variant="outline"
						aria-expanded={settingsOpen}
						onClick={() => {
							setPoolFormOpen(!settingsOpen);
							setBudgetFormOpen(!settingsOpen);
						}}
					>
						{settingsOpen ? "Hide settings" : "Change settings"}
					</Button>
				}
			/>
			<PageToolbar appearance="inline">
				<nav aria-label="Capacity views" className="flex flex-wrap gap-1">
					<Link
						href="/work/capacity"
						variant="navigation"
						aria-current={view === "resources" ? "page" : undefined}
					>
						Resources
					</Link>
					<Link
						href="/work/capacity?view=budgets"
						variant="navigation"
						aria-current={view === "budgets" ? "page" : undefined}
					>
						Budgets
					</Link>
				</nav>
			</PageToolbar>
			<Collapsible open={settingsOpen} hidden={!settingsOpen}>
				<CollapsibleContent keepMounted>
					<PageGrid>
						<ResponsiveFormSurface
							title={
								poolVersion ? "Edit shared resource" : "Add a shared resource"
							}
							description="Name something only a limited number of Work Items can use at once, and say how many. A place is reserved when work starts and freed when it ends."
							mobileOpen={poolFormOpen}
							onMobileOpenChange={setPoolFormOpen}
						>
							<form
								className="grid gap-3"
								onSubmit={(event) => {
									event.preventDefault();
									void poolForm.handleSubmit();
								}}
							>
								<FormField
									form={poolForm}
									name="resourceKey"
									label="Resource key"
								>
									{(field, meta) => (
										<FormInput
											field={field}
											{...meta}
											disabled={Boolean(poolVersion)}
										/>
									)}
								</FormField>
								<FormField
									form={poolForm}
									name="capacity"
									label="How many at once"
								>
									{(field, meta) => (
										<FormInput field={field} {...meta} type="number" min="1" />
									)}
								</FormField>
								<FormField
									form={poolForm}
									name="allocationMode"
									label="How it is shared"
								>
									{(field, meta) => (
										<FormSelect field={field} {...meta}>
											<SelectItem value="capacity">
												Up to the limit at once
											</SelectItem>
											<SelectItem value="exclusive">One at a time</SelectItem>
										</FormSelect>
									)}
								</FormField>
								<Button type="submit" disabled={putPool.isPending}>
									{poolVersion ? `Save version ${poolVersion}` : "Add resource"}
								</Button>
								<MutationError error={putPool.error} />
							</form>
						</ResponsiveFormSurface>
						<ResponsiveFormSurface
							title={budgetVersion ? "Edit budget" : "Add a budget"}
							description="Choose what the budget applies to and set a spending limit in US dollars."
							mobileOpen={budgetFormOpen}
							onMobileOpenChange={setBudgetFormOpen}
						>
							<form
								className="grid gap-3"
								onSubmit={(event) => {
									event.preventDefault();
									void budgetForm.handleSubmit();
								}}
							>
								<FormField
									form={budgetForm}
									name="scopeType"
									label="Applies to"
								>
									{(field, meta) => (
										<FormSelect
											field={field}
											{...meta}
											disabled={Boolean(budgetVersion)}
										>
											<SelectItem value="organization">Organization</SelectItem>
											<SelectItem value="project">Project</SelectItem>
											<SelectItem value="case">Work group</SelectItem>
											<SelectItem value="work_item">Work Item</SelectItem>
										</FormSelect>
									)}
								</FormField>
								{budgetScopeType !== "organization" ? (
									<FormField
										form={budgetForm}
										name="scopeId"
										label={
											budgetScopeType === "project"
												? "Project"
												: budgetScopeType === "case"
													? "Work group"
													: "Work Item"
										}
									>
										{(field) =>
											budgetVersion ? (
												<BudgetScopeLink
													scopeType={budgetScopeType}
													scopeId={field.state.value as string}
													scopeName={budgetScopeName(
														budgetScopeType,
														field.state.value as string,
													)}
												/>
											) : (
												<FormPicker
													key={budgetScopeType}
													field={field}
													label="Choose one"
													options={
														budgetScopeType === "project"
															? projectOptions
															: budgetScopeType === "case"
																? epicOptions
																: workItemPicker.options
													}
													onSearch={
														budgetScopeType === "work_item"
															? workItemPicker.onSearch
															: undefined
													}
												/>
											)
										}
									</FormField>
								) : null}
								<FormField
									form={budgetForm}
									name="limitUsd"
									label="Spending limit (US dollars)"
								>
									{(field, meta) => (
										<FormInput field={field} {...meta} inputMode="decimal" />
									)}
								</FormField>
								<FormField
									form={budgetForm}
									name="reservationUsd"
									label="Amount held back (US dollars)"
								>
									{(field, meta) => (
										<FormInput field={field} {...meta} inputMode="decimal" />
									)}
								</FormField>
								<Button type="submit" disabled={putBudget.isPending}>
									{budgetVersion
										? `Save version ${budgetVersion}`
										: "Add budget"}
								</Button>
								<MutationError error={putBudget.error} />
							</form>
						</ResponsiveFormSurface>
					</PageGrid>
				</CollapsibleContent>
			</Collapsible>
			{pools.isPending || budgets.isPending ? (
				<WorkListSkeleton />
			) : pools.isError || budgets.isError ? (
				<WorkReadFailure
					title="Capacity unavailable"
					error={pools.error ?? budgets.error}
					onRetry={() =>
						Promise.all([
							...(pools.isError
								? [pools.refetch({ cancelRefetch: false })]
								: []),
							...(budgets.isError
								? [budgets.refetch({ cancelRefetch: false })]
								: []),
						])
					}
					retrying={pools.isFetching || budgets.isFetching}
				/>
			) : view === "resources" ? (
				<PageSection aria-labelledby="capacity-resources-title">
					<SectionHeader>
						<SectionHeading>
							<SectionTitle id="capacity-resources-title">
								Shared resources
							</SectionTitle>
							{resourceKey ? (
								<SectionDescription className="wrap-anywhere">
									Showing only {resourceKey}
								</SectionDescription>
							) : null}
						</SectionHeading>
						<SectionActions role="group" aria-label="Filter shared resources">
							<Link
								href="/work/capacity?saturated=false"
								variant="navigation"
								aria-current={
									!resourceKey && !saturatedOnly ? "page" : undefined
								}
							>
								All
							</Link>
							<Link
								href="/work/capacity?saturated=true"
								variant="navigation"
								aria-current={
									!resourceKey && saturatedOnly ? "page" : undefined
								}
							>
								Only full
							</Link>
						</SectionActions>
					</SectionHeader>
					<Card>
						<CardContent>
							{pools.data.data.length ? (
								<Collection appearance="inline">
									{pools.data.data.map(
										({
											pool,
											activeReserved,
											effectiveAvailable,
											...reservationDetails
										}) => (
											<li
												className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-3"
												key={pool.id}
											>
												<div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
													<strong>{pool.resourceKey}</strong>
													<div className="flex flex-wrap items-center gap-2">
														<Badge
															variant={
																effectiveAvailable <= 0 ? "warning" : "outline"
															}
														>
															{effectiveAvailable <= 0
																? "Full"
																: `${effectiveAvailable} free`}
														</Badge>
														<Text as="span" role="label" tone="secondary">
															{activeReserved} in use · version {pool.version}
														</Text>
													</div>
													<ResourceHolders
														details={reservationDetails}
														names={names}
														activeReserved={activeReserved}
													/>
												</div>
												<Button
													size="sm"
													variant="outline"
													onClick={() => {
														poolForm.setFieldValue(
															"resourceKey",
															pool.resourceKey,
														);
														poolForm.setFieldValue(
															"allocationMode",
															pool.allocationMode,
														);
														poolForm.setFieldValue(
															"capacity",
															String(pool.capacity),
														);
														setPoolVersion(pool.version);
														setPoolFormOpen(true);
													}}
												>
													Edit
												</Button>
											</li>
										),
									)}
								</Collection>
							) : (
								<WorkEmpty
									title={
										saturatedOnly
											? "Nothing is full"
											: "No shared resources yet"
									}
									description={
										saturatedOnly
											? "No shared resource is full right now."
											: "Choose Change settings to add the first one."
									}
								/>
							)}
							<PageControls
								label="shared resources"
								hasPrevious={poolPaging.hasPrevious}
								hasNext={Boolean(pools.data.nextCursor)}
								onPrevious={poolPaging.reset}
								onBack={poolPaging.previous}
								onNext={() => {
									if (pools.data.nextCursor)
										poolPaging.next(pools.data.nextCursor);
								}}
							/>
						</CardContent>
					</Card>
				</PageSection>
			) : (
				<PageSection aria-labelledby="capacity-budgets-title">
					<SectionHeader>
						<SectionHeading>
							<SectionTitle id="capacity-budgets-title">Allowance</SectionTitle>
						</SectionHeading>
						<SectionActions role="group" aria-label="Filter budgets">
							<Link
								href="/work/capacity?view=budgets"
								variant="navigation"
								aria-current={!exhaustedOnly ? "page" : undefined}
							>
								All budgets
							</Link>
							<Link
								href="/work/capacity?view=budgets&exhausted=true"
								variant="navigation"
								aria-current={exhaustedOnly ? "page" : undefined}
							>
								Exhausted
							</Link>
						</SectionActions>
					</SectionHeader>
					<Card>
						<CardContent>
							{visibleBudgets.length ? (
								<Collection appearance="inline">
									{visibleBudgets.map(
										({ envelope, committedMicros, availableMicros }) => (
											<li
												className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-3"
												key={envelope.id}
											>
												<div className="min-w-0 break-words">
													<strong>
														<BudgetScopeLink
															scopeType={envelope.scopeType}
															scopeId={envelope.scopeId}
															scopeName={budgetScopeName(
																envelope.scopeType,
																envelope.scopeId,
															)}
														/>
													</strong>
													<div className="flex flex-wrap items-center gap-2">
														<Badge
															variant={
																availableMicros <= 0 ? "error" : "outline"
															}
														>
															{availableMicros > 0
																? "Available"
																: envelope.mode === "alert"
																	? "Over limit"
																	: "Exhausted"}
														</Badge>
														<Text as="span" role="label" tone="secondary">
															{envelope.currency === "credits"
																? `${creditAmount(committedMicros)} of ${creditAmount(envelope.limitMicros)} credits spent`
																: `${formatUsdMicros(committedMicros)} committed · ${formatUsdMicros(availableMicros)} left`}
														</Text>
													</div>
													<Collapsible>
														<CollapsibleDefaultTrigger>
															Budget details
														</CollapsibleDefaultTrigger>
														<CollapsibleDefaultContent>
															<Text as="span" role="label" tone="secondary">
																{envelope.currency === "credits"
																	? envelope.mode === "alert"
																		? "Alert only: owners are told at 80% and 100%, and spending continues past the limit · version "
																		: "Tool runs and model calls stop at the limit; owners are told at 80% and asked to raise it at 100% · version "
																	: "Version "}
																{envelope.version}
															</Text>
														</CollapsibleDefaultContent>
													</Collapsible>
												</div>
												{envelope.currency === "USD" &&
												envelope.scopeType !== "objective" ? (
													<Button
														size="sm"
														variant="outline"
														onClick={() => {
															budgetForm.setFieldValue(
																"scopeType",
																// Shown only for USD budgets, which have no objective scope.
																envelope.scopeType as Exclude<
																	typeof envelope.scopeType,
																	"objective"
																>,
															);
															budgetForm.setFieldValue(
																"scopeId",
																envelope.scopeId,
															);
															budgetForm.setFieldValue(
																"limitUsd",
																microsToUsd(envelope.limitMicros),
															);
															budgetForm.setFieldValue(
																"reservationUsd",
																microsToUsd(envelope.reservationMicros),
															);
															setBudgetVersion(envelope.version);
															setBudgetFormOpen(true);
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
									title={exhaustedOnly ? "No exhausted budgets" : "No budgets"}
									description={
										exhaustedOnly
											? "No exhausted budgets on this page. Use Next page to check more budgets."
											: "No budgets on this page."
									}
								/>
							)}
							<PageControls
								label="budgets"
								hasPrevious={budgetPaging.hasPrevious}
								hasNext={Boolean(budgets.data.nextCursor)}
								onPrevious={budgetPaging.reset}
								onBack={budgetPaging.previous}
								onNext={() => {
									if (budgets.data.nextCursor)
										budgetPaging.next(budgets.data.nextCursor);
								}}
							/>
						</CardContent>
					</Card>
				</PageSection>
			)}
		</Page>
	);
}
