import { formatCredits } from "@/lib/format";
import {
	type BillingCatalogPlan,
	type BillingOverview,
	SelfServeCheckoutPlanSchema,
} from "@tedix/api-contract/schemas/billing";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { BillingCard, BillingCardSkeleton } from "@/components/billing-card";
import { formatResetDate } from "@/components/billing-credit-usage";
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
import { type CreditPlan } from "@/lib/billing-credits";
import { formatBillingAmount, formatCurrencyAmount } from "@/lib/billing-price";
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

function billingReturnUrl(checkout?: "success" | "cancelled") {
	const url = new URL("/admin/billing?tab=plan", window.location.origin);
	if (checkout) url.searchParams.set("checkout", checkout);
	return url.toString();
}

function planPrice(plan: CreditPlan) {
	return plan.priceMicros === 0
		? "Free"
		: `${formatBillingAmount(plan.priceMicros, plan.currency)} a month`;
}

/** "€49 a month organization fee", "€10 a month for each builder", … */
function catalogPlanPrices({ currency, pricing }: BillingCatalogPlan) {
	const price = (micros: number) => formatBillingAmount(micros, currency);
	const builders = (count: number) =>
		`${count} ${count === 1 ? "builder" : "builders"} included`;
	const agentLimits = [
		pricing.activeAgentVolume &&
			`${price(pricing.activeAgentVolume.micros)} above ${pricing.activeAgentVolume.aboveAgents}`,
		pricing.maxActiveAgents !== null && `up to ${pricing.maxActiveAgents}`,
	].filter(Boolean);
	return [
		pricing.organizationFeeMicros === 0
			? "No organization fee"
			: `${price(pricing.organizationFeeMicros)} a month organization fee`,
		pricing.perOrganizationMicros !== null &&
			`${price(pricing.perOrganizationMicros)} a month for each organization`,
		pricing.builderSeatMicros === 0
			? builders(pricing.includedBuilderSeats)
			: `${price(pricing.builderSeatMicros)} a month for each builder${
					pricing.includedBuilderSeats > 0
						? `, ${builders(pricing.includedBuilderSeats)}`
						: ""
				}`,
		[
			`${price(pricing.activeAgentMicros)} a month for each active agent`,
			...agentLimits,
		].join(", "),
	].filter((line): line is string => typeof line === "string");
}

const FREE_ROLE_NAMES = { approver: "Approvers", viewer: "viewers" };

function freeRolesNote(plans: BillingCatalogPlan[]) {
	const roles = [...new Set(plans.flatMap((plan) => plan.pricing.freeRoles))];
	if (roles.length === 0) return null;
	const names = roles.map((role) => FREE_ROLE_NAMES[role]);
	const listed =
		names.length === 1
			? names[0]!
			: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
	return `${listed.charAt(0).toUpperCase()}${listed.slice(1)} are free.`;
}

export function SubscriptionSection({
	overview,
}: {
	overview: BillingOverview;
}) {
	const { account, plan, credits } = overview;
	const internal =
		account.billingMode === "internal" ||
		(account.hasIncludedCreditsOverride && !account.hasPaidPlan);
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
	const checkout = useMutation({
		mutationFn: (tier: (typeof SelfServeCheckoutPlanSchema.options)[number]) =>
			osApi.billing.createCheckout({
				tier,
				successUrl: billingReturnUrl("success"),
				cancelUrl: billingReturnUrl("cancelled"),
			}),
		onSuccess: ({ checkoutUrl }) => {
			window.location.href = checkoutUrl;
		},
	});
	const portal = useMutation({
		mutationFn: () =>
			osApi.billing.createPortal({ returnUrl: billingReturnUrl() }),
		onSuccess: ({ portalUrl }) => {
			window.location.href = portalUrl;
		},
	});

	return (
		<div
			className={
				account.hasStripeCustomer
					? "grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"
					: "grid gap-4"
			}
		>
			<div className="grid min-w-0 content-start gap-4">
				<BillingCard
					title="Current plan"
					actions={
						<Badge variant="secondary">{STATUSES[account.status]}</Badge>
					}
					bodyClassName="grid gap-2"
				>
					<Text role="dialog" weight="semibold">
						{plan.name}
					</Text>
					{planLabel && <Text weight="medium">{planLabel}</Text>}
					<Text>{formatCredits(credits.includedCredits)} a month</Text>
					<Text tone="secondary">
						{account.status === "trial"
							? "Trial ends"
							: account.status === "cancelled"
								? "Period ends"
								: "Renews"}{" "}
						{formatResetDate(account.periodEnd)}
					</Text>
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
				{!hasContract && (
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
										return (
											<Surface key={option.key} className="grid gap-1 p-4">
												<div className="flex items-center gap-2">
													<Text weight="semibold">{option.name}</Text>
													{option.key === plan.key && (
														<Badge variant="secondary">Current plan</Badge>
													)}
												</div>
												{catalogPlanPrices(option).map((line) => (
													<Text key={line}>{line}</Text>
												))}
												{!account.hasPaidPlan && tier.success && (
													<Button
														variant="outline"
														className="mt-2 justify-self-start"
														loading={
															checkout.isPending &&
															checkout.variables === tier.data
														}
														disabled={checkout.isPending}
														onClick={() => checkout.mutate(tier.data)}
													>
														Choose {option.name}
													</Button>
												)}
											</Surface>
										);
									})}
								</div>
								{checkout.isError && (
									<div role="alert">
										<Text tone="error">
											{errorMessage(
												checkout.error,
												"Could not open Stripe Checkout",
											)}
										</Text>
									</div>
								)}
								<Text tone="secondary">
									{[
										freeRolesNote(plans.data),
										"An active agent is a tedi or registered external agent that ran at least once in the month. AI use is charged in credits on top.",
										account.hasPaidPlan
											? "Use the billing portal to manage your subscription."
											: "Contact your account team for Enterprise or Group.",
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
				)}
				{portal.isError && (
					<Text tone="error">
						{errorMessage(portal.error, "Could not open the billing portal")}
					</Text>
				)}
			</div>
			{account.hasStripeCustomer && (
				<PaymentDetails
					openPortal={() => portal.mutate()}
					pending={portal.isPending}
				/>
			)}
		</div>
	);
}

function ActiveAgentsCard({ agents }: { agents: BillingOverview["agents"] }) {
	const agentWord = agents.activeCount === 1 ? "agent" : "agents";
	return (
		<BillingCard
			title="Active agents this period"
			description="Each tedi or registered external agent with a run or tool call in this period is billed at the plan's agent price."
			bodyClassName="grid gap-3 p-0"
		>
			<div className="grid gap-1 px-4 pt-3">
				<Text weight="medium">
					{agents.activeCount} {agentWord}
					{agents.unitPriceMicros > 0 &&
						` × ${formatBillingAmount(agents.unitPriceMicros, agents.currency)} = ${formatBillingAmount(agents.amountMicros, agents.currency)}`}
				</Text>
				{agents.unitPriceMicros === 0 && (
					<Text tone="secondary">
						The plan does not set an agent price yet.
					</Text>
				)}
			</div>
			<BillingDataTable
				data={agents.items}
				rowKey="id"
				emptyTitle="No agents were active this period."
				columns={[
					{
						header: "Agent",
						accessor: (agent) => agent.name,
					},
					{
						header: "Kind",
						accessor: (agent) =>
							agent.kind === "tedi" ? "Tedi" : "External agent",
					},
					{
						header: "Last activity",
						align: "right",
						accessor: (agent) => formatResetDate(agent.lastActivityAt, true),
					},
				]}
			/>
		</BillingCard>
	);
}

function PaymentDetails({
	openPortal,
	pending,
}: {
	openPortal: () => void;
	pending: boolean;
}) {
	const details = useQuery(osQuery.billing.getPaymentDetails.queryOptions({}));
	return (
		<div className="grid min-w-0 content-start gap-4">
			<BillingCard title="Payment method" bodyClassName="grid gap-3">
				{details.isPending ? (
					<BillingCardSkeleton label="Loading payment method" />
				) : details.isError ? (
					<LoadError
						title="Payment details could not be loaded"
						error={details.error}
						onRetry={() => void details.refetch()}
					/>
				) : (
					<Text>{details.data.method ?? "No payment method on file."}</Text>
				)}
				<Button
					variant="outline"
					loading={pending}
					disabled={pending}
					onClick={openPortal}
					className="justify-self-start"
				>
					Manage in portal
				</Button>
			</BillingCard>
			<BillingCard title="Billing email">
				{details.isPending ? (
					<BillingCardSkeleton label="Loading billing email" />
				) : (
					<Text className="break-all">
						{details.isError
							? "Billing email is unavailable."
							: (details.data.email ?? "No billing email on file.")}
					</Text>
				)}
			</BillingCard>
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
