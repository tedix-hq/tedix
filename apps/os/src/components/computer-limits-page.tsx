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
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { SelectItem } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import {
	WorkEmpty,
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { osApi } from "@/lib/api";
import { useOsFormattingPreferences } from "@/lib/format";
import {
	osQueryKeys,
	workFleetQueryOptions,
	workResourcePoolsQueryOptions,
	workSchedulerQueryOptions,
} from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";
import {
	MutationError,
	namedWorkPrincipal,
	PageControls,
	useCursorPaging,
	useWorkPrincipalNames,
} from "./work-operations-shared";

const limitSchema = z.object({
	resourceKey: z.string().trim().min(1, "Enter a name."),
	allocationMode: z.enum(["exclusive", "capacity"]),
	capacity: z
		.string()
		.regex(/^\d+$/, "Enter a whole number.")
		.transform(Number)
		.refine((value) => value >= 1, "Value must be at least 1."),
});

interface LimitHolder {
	attemptId: string;
	workItemId: string;
	workTitle: string;
	executorType: string;
	executorId: string | null;
	externalSessionKey: string | null;
	quantity: number;
	expiresAt: string;
}

/** Who is using one shared limit right now, and until when. */
export function LimitHolders({
	details,
	names,
	activeReserved,
}: {
	details: { holders?: LimitHolder[]; holdersTruncated?: boolean };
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
					{holder.quantity} in use until{" "}
					<time
						dateTime={holder.expiresAt}
						title={absoluteTime(holder.expiresAt)}
					>
						{absoluteTime(holder.expiresAt)}
					</time>
					{holder.externalSessionKey ? (
						<Text as="span" role="label" tone="secondary">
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
			{activeReserved ? (
				<Text as="p" role="label" tone="secondary">
					To use this too, open the Work Item above and coordinate, or wait
					until it is free and start your work again.
				</Text>
			) : null}
		</div>
	);
}

/**
 * The Limits tab: things only a few tasks may use at once (a file, a test
 * machine, a release) and which of them are full right now.
 */
export function ComputerLimitsPage({
	resourceKey,
	fullOnly = false,
	onFullOnlyChange,
}: {
	resourceKey?: string;
	fullOnly?: boolean;
	/** Choosing All or Full also clears a single-limit filter. */
	onFullOnlyChange: (fullOnly: boolean) => void;
}) {
	const client = useQueryClient();
	const paging = useCursorPaging<string>();
	const limits = useQuery(
		workResourcePoolsQueryOptions(paging.cursor, resourceKey, fullOnly),
	);
	const names = useWorkPrincipalNames(limits.data?.data[0]?.pool.orgId);
	useEffect(() => paging.reset(), [resourceKey, fullOnly]);
	const [version, setVersion] = useState<number | undefined>();
	const [formOpen, setFormOpen] = useState(false);
	const save = useMutation({
		mutationFn: (value: z.output<typeof limitSchema>) =>
			osApi.workItems.putResourcePool({
				resourceKey: value.resourceKey,
				allocationMode: value.allocationMode,
				capacity: value.capacity,
				...(version ? { expectedVersion: version } : {}),
			}),
		onSuccess: async () => {
			form.reset();
			setVersion(undefined);
			setFormOpen(false);
			paging.reset();
			await Promise.all([
				client.invalidateQueries({ queryKey: osQueryKeys.workResourcePools() }),
				client.invalidateQueries({
					queryKey: workSchedulerQueryOptions().queryKey,
				}),
				client.invalidateQueries({
					queryKey: workFleetQueryOptions().queryKey,
				}),
			]);
		},
	});
	const form = useZodForm({
		schema: limitSchema,
		defaultValues: {
			resourceKey: "",
			allocationMode: "capacity",
			capacity: "1",
		},
		validateOn: "submit",
		onSubmit: ({ value }) => save.mutate(value),
	});
	return (
		<PageSection aria-labelledby="computer-limits-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="computer-limits-title">Shared limits</SectionTitle>
					<SectionDescription className="wrap-anywhere">
						{resourceKey
							? `Showing only ${resourceKey}`
							: "Things only a few tasks can use at once, and which of them are full."}
					</SectionDescription>
				</SectionHeading>
				<SectionActions role="group" aria-label="Filter shared limits">
					{/* A single-limit filter leaves both segments unpressed. */}
					<SegmentedControl<"all" | "full" | "one">
						ariaLabel="Which limits to show"
						compact
						value={resourceKey ? "one" : fullOnly ? "full" : "all"}
						onValueChange={(value) => onFullOnlyChange(value === "full")}
						options={[
							{ value: "all", label: "All" },
							{ value: "full", label: "Full" },
						]}
					/>
					<Button
						size="sm"
						variant="outline"
						aria-expanded={formOpen}
						onClick={() => {
							if (formOpen) {
								form.reset();
								setVersion(undefined);
							}
							setFormOpen(!formOpen);
						}}
					>
						{formOpen ? "Cancel" : "Add a limit"}
					</Button>
				</SectionActions>
			</SectionHeader>
			{formOpen ? (
				<ResponsiveFormSurface
					title={version ? "Edit shared limit" : "Add a shared limit"}
					description="Name something only a few tasks can use at once and say how many. A place is taken when a task starts and freed when it ends."
					mobileOpen={formOpen}
					onMobileOpenChange={setFormOpen}
				>
					<form
						className="grid gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							void form.handleSubmit();
						}}
					>
						<FormField form={form} name="resourceKey" label="Name">
							{(field, meta) => (
								<FormInput
									field={field}
									{...meta}
									disabled={Boolean(version)}
								/>
							)}
						</FormField>
						<FormField form={form} name="capacity" label="How many at once">
							{(field, meta) => (
								<FormInput field={field} {...meta} type="number" min="1" />
							)}
						</FormField>
						<FormField
							form={form}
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
						<Button type="submit" disabled={save.isPending}>
							{version ? "Save limit" : "Add limit"}
						</Button>
						<MutationError error={save.error} />
					</form>
				</ResponsiveFormSurface>
			) : null}
			{limits.isPending ? (
				<WorkListSkeleton label="Loading shared limits" />
			) : limits.isError ? (
				<WorkReadFailure
					title="Shared limits unavailable"
					error={limits.error}
					onRetry={() => limits.refetch({ cancelRefetch: false })}
					retrying={limits.isFetching}
				/>
			) : (
				<Card>
					<CardContent>
						{limits.data.data.length ? (
							<Collection appearance="inline">
								{limits.data.data.map(
									({
										pool,
										activeReserved,
										effectiveAvailable,
										...details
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
														{activeReserved} in use of {pool.capacity}
													</Text>
												</div>
												<LimitHolders
													details={details}
													names={names}
													activeReserved={activeReserved}
												/>
											</div>
											<Button
												size="sm"
												variant="outline"
												onClick={() => {
													form.setFieldValue("resourceKey", pool.resourceKey);
													form.setFieldValue(
														"allocationMode",
														pool.allocationMode,
													);
													form.setFieldValue("capacity", String(pool.capacity));
													setVersion(pool.version);
													setFormOpen(true);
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
								title={fullOnly ? "Nothing is full" : "No shared limits yet"}
								description={
									fullOnly
										? "Every shared limit has room right now."
										: "Choose Add a limit to set the first one."
								}
							/>
						)}
						<PageControls
							label="shared limits"
							hasPrevious={paging.hasPrevious}
							hasNext={Boolean(limits.data.nextCursor)}
							onPrevious={paging.reset}
							onBack={paging.previous}
							onNext={() => {
								if (limits.data.nextCursor) paging.next(limits.data.nextCursor);
							}}
						/>
					</CardContent>
				</Card>
			)}
		</PageSection>
	);
}
