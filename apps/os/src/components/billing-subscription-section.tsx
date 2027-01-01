import { formatResetDate } from "@/lib/credit-period";
import { formatCredits } from "@/lib/format";
import {
	type BillingCatalogPlan,
	type BillingOverview,
	SelfServeCheckoutPlanSchema,
} from "@tedix/api-contract/schemas/billing";
import { billingPlanFitReasons } from "@tedix/api-contract/utils/billing-plan-fit";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { BillingCard, BillingCardSkeleton } from "@/components/billing-card";
import {
	type AddCredits,
	CreditsPausedAlert,
	includedCreditsLabel,
	PLAN_END_KEEPS,
	PLAN_END_STOPS,
	PlanEndedAlert,
} from "@/components/billing-credit-usage";
import {
	ActiveAgentsCard,
	catalogPlanPrices,
	freeRolesNote,
	PaymentDetails,
	planPrice,
} from "@/components/billing-subscription-details";
import { PlanAiLimitDialog } from "@/components/billing-plan-ai-limit";
import {
	BILLING_PAGE_SIZE,
	BillingDataTable,
} from "@/components/billing-table";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { Pagination } from "@/components/kumo/pagination";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { formatCurrencyAmount } from "@/lib/billing-price";
import { errorMessage } from "@/lib/orpc-error";
import { billingPlansQueryOptions } from "@/lib/query-options/billing";
import { osQuery } from "@/lib/os-query-options";

const STATUSES = {
	trial: "Trial",
	active: "Active",
	past_due: "Payment overdue",
	cancelled: "Cancelled",
	suspended: "Suspended",
};

type SelfServeTier = (typeof SelfServeCheckoutPlanSchema.options)[number];

export function SubscriptionSection({
	overview,
	onAddCredits,
}: {
	overview: BillingOverview;
	onAddCredits?: AddCredits;
}) {
	const { account, plan, credits } = overview;
	const ended = account.status === "cancelled";
	const internal =
		account.billingMode === "internal" ||
		(account.hasIncludedCreditsOverride && !account.hasPaidPlan && !ended);
	const endsAt = ended ? null : account.accessEndsAt;
	const hasContract =
		plan.key === "enterprise" ||
		plan.key === "group" ||
		account.billingMode === "invoice" ||
		internal ||
		credits.includedCredits !== plan.includedCredits;
	const planLabel = internal
		? "Internal account"
		: account.hasPaidPlan && plan.priceMicros > 0
			? planPrice(plan)
			: plan.key === "starter" && plan.priceMicros === 0
				? "Free"
				: null;
	const testMode = overview.stripeEnvironment === "test";
	const plans = useQuery({
		...billingPlansQueryOptions(),
		enabled: !hasContract,
	});
	const [choosing, setChoosing] = useState<{
		tier: SelfServeTier;
		plan: BillingCatalogPlan;
	} | null>(null);
	const checkout = useMutation({
		mutationFn: (input: {
			tier: SelfServeTier;
			payAsYouGoMonthlyCapMicros?: number | null;
		}) => osApi.billing.createCheckout(input),
		onSuccess: ({ checkoutUrl }) => {
			window.location.href = checkoutUrl;
		},
	});
	const checkoutError = checkout.isError
		? errorMessage(checkout.error, "Could not open Stripe Checkout")
		: null;
	// On this tab the plans sit below the fold, so "Choose a plan" scrolls there.
	const plansRef = useRef<HTMLDivElement>(null);
	const addCredits: AddCredits | undefined =
		onAddCredits &&
		((section) => {
			if (section === "plan" && plansRef.current) {
				plansRef.current.scrollIntoView({ block: "start" });
				return;
			}
			onAddCredits(section);
		});
	const portal = useMutation({
		mutationFn: () => osApi.billing.createPortal({}),
		onSuccess: ({ portalUrl }) => {
			window.location.href = portalUrl;
		},
	});

	return (
		<div
			className={
				account.hasStripeCustomer
					? "grid gap-tedix-section lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"
					: "grid gap-tedix-section"
			}
		>
			<div className="grid min-w-0 content-start gap-tedix-section">
				<PlanEndedAlert overview={overview} />
				<CreditsPausedAlert overview={overview} onAddCredits={addCredits} />
				<BillingCard
					title="Current plan"
					actions={
						<Badge variant="secondary">{STATUSES[account.status]}</Badge>
					}
					bodyClassName="grid gap-2"
				>
					<Text role="dialog" weight="semibold">
						{ended ? "No plan" : plan.name}
					</Text>
					{planLabel && !ended && <Text weight="medium">{planLabel}</Text>}
					<Text>
						{account.status === "trial" && credits.includedCredits > 0
							? `${formatCredits(credits.includedCredits)} for the trial`
							: includedCreditsLabel(credits.includedCredits)}
					</Text>
					{!ended && (
						<Text tone="secondary">
							{account.status === "trial"
								? "Trial ends"
								: endsAt
									? "Ends"
									: "Renews"}{" "}
							{formatResetDate(endsAt ?? account.periodEnd)}
						</Text>
					)}
					{endsAt && account.billingMode === "stripe" && (
						<>
							<Text tone="secondary">
								Your subscription is cancelled and will not renew. The plan
								works until that date.
							</Text>
							<Text tone="secondary">
								{`After that, these stop until you choose a plan: ${PLAN_END_STOPS}`}
							</Text>
							<Text tone="secondary">
								{`These keep working, with no end date: ${PLAN_END_KEEPS}`}
							</Text>
						</>
					)}
					{internal ? (
						<Text tone="secondary">Credits are set by Tedix</Text>
					) : (
						hasContract && (
							<Text tone="secondary">
								Contact your account team to change your plan.
							</Text>
						)
					)}
					{testMode && <Text tone="secondary">Billing is in test mode.</Text>}
				</BillingCard>
				<ActiveAgentsCard agents={overview.agents} />
				{portal.isError && (
					<Text tone="error">
						{errorMessage(portal.error, "Could not open the billing portal")}
					</Text>
				)}
			</div>
			{!hasContract && (
				<div ref={plansRef} className="col-span-full min-w-0">
					<BillingCard title="Plans" bodyClassName="grid gap-3">
						{plans.isPending ? (
							<BillingCardSkeleton label="Loading plans" />
						) : plans.isError ? (
							<LoadError
								title="Plans could not be loaded"
								error={plans.error}
								onRetry={() => void plans.refetch()}
							/>
						) : plans.data.length ? (
							<>
								<div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
									{plans.data.map((option) => {
										const tier = SelfServeCheckoutPlanSchema.safeParse(
											option.key,
										);
										const showChoice = !account.hasPaidPlan && tier.success;
										const reasons = showChoice
											? billingPlanFitReasons(option, {
													builders: overview.builderCount,
													activeAgents: overview.agents.activeCount,
												})
											: [];
										return (
											<Surface
												key={option.key}
												tier="panel"
												className="flex flex-col gap-1 p-4"
											>
												<div className="flex items-center gap-2">
													<Text weight="semibold">{option.name}</Text>
													{option.key === plan.key && (
														<Badge variant="secondary">Current plan</Badge>
													)}
												</div>
												{catalogPlanPrices(option).map((line) => (
													<Text key={line}>{line}</Text>
												))}
												<Text weight="medium">
													{includedCreditsLabel(option.includedCredits)}
												</Text>
												<Text tone="secondary" className="pb-3">
													Each plan includes a monthly allowance of tool runs.
													These use no credits, even when your credit balance is
													zero.
												</Text>
												{reasons.map((reason) => (
													<Text key={reason} tone="error" className="pb-2">
														{reason}
													</Text>
												))}
												{showChoice && (
													<Button
														variant="outline"
														className="mt-auto self-start"
														loading={
															checkout.isPending &&
															checkout.variables.tier === tier.data
														}
														disabled={checkout.isPending || reasons.length > 0}
														onClick={() => {
															if (!option.allowOverage) {
																checkout.mutate({ tier: tier.data });
																return;
															}
															checkout.reset();
															setChoosing({ tier: tier.data, plan: option });
														}}
													>
														Choose {option.name}
													</Button>
												)}
											</Surface>
										);
									})}
								</div>
								{checkoutError && !choosing && (
									<div role="alert">
										<Text tone="error">{checkoutError}</Text>
									</div>
								)}
								{choosing && (
									<PlanAiLimitDialog
										tier={choosing.tier}
										plan={choosing.plan}
										trial={account.status === "trial"}
										pending={checkout.isPending}
										error={checkoutError}
										onContinue={(payAsYouGoMonthlyCapMicros) =>
											checkout.mutate({
												tier: choosing.tier,
												payAsYouGoMonthlyCapMicros,
											})
										}
										onClose={() => {
											checkout.reset();
											setChoosing(null);
										}}
									/>
								)}
								<Text tone="secondary">
									{[
										freeRolesNote(plans.data),
										"A builder is a person who can create and change things: an owner, admin or member.",
										"An active agent is a tedi or connected agent that ran at least once in the month. AI use is charged in credits on top.",
										account.status === "trial" &&
											"Unused trial credits end when your plan starts.",
										account.hasPaidPlan
											? "Use the billing portal to manage your subscription."
											: "For Enterprise or Group, choose Get help and tell us what you need.",
									]
										.filter(Boolean)
										.join(" ")}
								</Text>
							</>
						) : (
							<Empty
								appearance="inline"
								title="There are no plans available."
							/>
						)}
					</BillingCard>
				</div>
			)}
			{account.hasStripeCustomer && (
				<div className="min-w-0 lg:col-start-2 lg:row-start-1">
					<PaymentDetails
						openPortal={() => portal.mutate()}
						pending={portal.isPending}
					/>
				</div>
			)}
		</div>
	);
}

export function BillingDocumentsSection({ isTest }: { isTest: boolean }) {
	const [cursors, setCursors] = useState<string[]>([]);
	const page = cursors.length + 1;
	const result = useQuery(
		osQuery.billing.listInvoices.queryOptions({
			input: { cursor: cursors.at(-1) },
		}),
	);
	const next = result.data?.nextCursor;
	return (
		<BillingCard
			title="Invoices"
			description={isTest ? "Invoices here use test data." : undefined}
			bodyClassName="grid gap-3 p-0"
		>
			<BillingDataTable
				data={result.data?.invoices ?? []}
				rowKey="id"
				isLoading={result.isPending}
				error={result.isError ? "Invoices could not be loaded." : null}
				onRetry={() => void result.refetch()}
				emptyTitle={
					next
						? "Go to the next page to see earlier invoices."
						: "There are no invoices yet."
				}
				columns={[
					{
						header: "Invoice",
						accessor: (invoice) => invoice.number ?? "Invoice",
					},
					{
						header: "Issued",
						accessor: (invoice) => formatResetDate(invoice.issuedAt, true),
					},
					{
						header: "Total",
						align: "right",
						accessor: (invoice) =>
							formatCurrencyAmount(invoice.amountMinor / 100, invoice.currency),
					},
					{
						header: "Document",
						align: "right",
						accessor: (invoice) =>
							invoice.url && (
								<Link href={invoice.url} target="_blank" rel="noreferrer">
									View invoice
								</Link>
							),
					},
				]}
			/>
			{(next || page > 1) && (
				<Pagination
					page={page}
					perPage={BILLING_PAGE_SIZE}
					className="px-4 pb-3"
					hasNextPage={!!next}
					setPage={(target) => {
						if (target < page) setCursors(cursors.slice(0, target - 1));
						if (target === page + 1 && next) setCursors([...cursors, next]);
					}}
				>
					<Pagination.Controls controls="simple" />
				</Pagination>
			)}
		</BillingCard>
	);
}
