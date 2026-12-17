/**
 * Admin › Payments
 *
 * The route loader warms the ledger queries through the same URL input
 * builders as the page. The organization-wide accounts and reservations
 * are fetched when their tabs open.
 *
 * Everything on the page is readable with billing:read: the ledger, the
 * effective-budget lookup and budget increase requests for refused payments.
 * Setting or disabling a budget and registering an account require
 * billing:manage.
 */

import { BudgetPoliciesPanel } from "@/components/admin-payments-budgets-panel";
import { PaymentAccountsPanel } from "@/components/admin-payments-accounts-panel";
import {
	BudgetOverrideDialog,
	EffectiveBudgetLookup,
} from "@/components/admin-payments-effective-budget";
import { PaymentEventsTable } from "@/components/admin-payments-events-table";
import {
	PaymentsFilters,
	paymentWindowLabel,
} from "@/components/admin-payments-filters";
import {
	asText,
	budgetCheckDescription,
	formatMoney,
} from "@/components/admin-payments-format";
import { ReceiptDetails } from "@/components/admin-payments-receipt";
import { PaymentReservationsPanel } from "@/components/admin-payments-reservations-panel";
import { ToolSpendBreakdown } from "@/components/admin-payments-tool-spend";
import { LoadingArea } from "@/components/loading-area";
import { ListSkeleton } from "@/components/list-skeleton";
import { RestrictedNotice } from "@/components/restricted-notice";
import { useQuery } from "@tanstack/react-query";
import type { McpPaymentEvent } from "@tedix/api-contract/schemas/mcp-payments";
import { type ReactNode, useContext, useMemo, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { PageShell } from "@/components/kumo/page-shell";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { Skeleton } from "@/components/kumo/skeleton";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import {
	type AdminPaymentsSearch,
	paymentsEventsInput,
	paymentsPoliciesInput,
	paymentsSummaryInput,
	paymentsTediFilter,
} from "@/lib/admin-payments-search";
import {
	mcpPaymentsEventsQueryOptions,
	mcpPaymentsPoliciesQueryOptions,
	mcpPaymentsReceiptQueryOptions,
	mcpPaymentsSpendSummaryQueryOptions,
} from "@/lib/query-options/billing";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { asRecord } from "@tedix/api-contract/utils/is-record";

function PaymentsRestricted() {
	return (
		<RestrictedNotice
			title="You need billing access to review payments"
			description="Ask an organization owner for access."
		/>
	);
}

function PaymentsPending() {
	return (
		<div aria-busy="true" aria-label="Loading payments" className="space-y-4">
			<MetricGrid columns={4} aria-hidden>
				{Array.from({ length: 4 }).map((_, index) => (
					<MetricItem
						key={`payment-metric-${index}`}
						label={<Skeleton className="h-3 w-20" />}
						value={<Skeleton className="h-7 w-16" />}
						description={<Skeleton className="h-3 w-28 max-w-full" />}
					/>
				))}
			</MetricGrid>
			<ListSkeleton rows={1} rowClassName="h-24" />
			<div className="grid gap-4 2xl:grid-cols-[minmax(0,1fr)_18rem]">
				<ListSkeleton rows={1} rowClassName="h-96" />
				<ListSkeleton rows={1} rowClassName="h-96" />
			</div>
		</div>
	);
}

export function AdminPaymentsPage({
	search,
	onSearchChange,
}: {
	search: AdminPaymentsSearch;
	onSearchChange: (next: Partial<AdminPaymentsSearch>) => void;
}) {
	const context = useOsOperationalContext();
	const permissions = context.data?.authority.permissions;
	const agent = useContext(OsIdentityContext)?.agentSession === true;
	const canManageBilling =
		!agent && (permissions?.includes("billing:manage") ?? false);
	const canReadBilling =
		agent ||
		canManageBilling ||
		(permissions?.includes("billing:read") ?? false);

	return (
		<PageShell
			title="Agent payments"
			description={"Review paid tool spending, budgets, and receipts."}
			actions={
				<Badge variant="outline" className="w-fit">
					Test data
				</Badge>
			}
		>
			{!agent && context.isPending ? (
				<PaymentsPending />
			) : !agent && (context.isError || !context.data) ? (
				<LoadError
					title="Payments are unavailable"
					error={context.error}
					onRetry={() => {
						void context.refetch();
					}}
					retrying={context.isFetching}
				/>
			) : canReadBilling ? (
				<AdminPaymentsBody
					search={search}
					onSearchChange={onSearchChange}
					canManageBilling={canManageBilling}
				/>
			) : (
				<PaymentsRestricted />
			)}
		</PageShell>
	);
}

function AdminPaymentsBody({
	search,
	onSearchChange,
	canManageBilling,
}: {
	search: AdminPaymentsSearch;
	onSearchChange: (next: Partial<AdminPaymentsSearch>) => void;
	canManageBilling: boolean;
}) {
	const eventsQuery = useQuery({
		...mcpPaymentsEventsQueryOptions(paymentsEventsInput(search)),
		refetchInterval: 30_000,
	});
	const spendQuery = useQuery({
		...mcpPaymentsSpendSummaryQueryOptions(paymentsSummaryInput(search)),
		refetchInterval: 30_000,
	});
	const policiesQuery = useQuery({
		...mcpPaymentsPoliciesQueryOptions(paymentsPoliciesInput(search)),
		refetchInterval: 30_000,
	});
	const [overrideEvent, setOverrideEvent] = useState<McpPaymentEvent | null>(
		null,
	);
	const selectedReceiptId = search.receipt ?? null;
	const receiptQuery = useQuery({
		...mcpPaymentsReceiptQueryOptions(selectedReceiptId ?? ""),
		enabled: selectedReceiptId !== null,
	});

	const events = eventsQuery.data?.events;
	const policies = policiesQuery.data?.policies;
	const latestBudget = useMemo(() => findLatestBudget(events ?? []), [events]);
	const droppedTediFilter =
		search.tedi !== undefined && paymentsTediFilter(search) === undefined;

	if (
		eventsQuery.isPending ||
		spendQuery.isPending ||
		policiesQuery.isPending
	) {
		return <PaymentsPending />;
	}

	if (
		eventsQuery.isError ||
		spendQuery.isError ||
		policiesQuery.isError ||
		!events ||
		!spendQuery.data ||
		!policies
	) {
		return (
			<LoadError
				title="The payment ledger could not be read"
				error={eventsQuery.error ?? spendQuery.error ?? policiesQuery.error}
				onRetry={() => {
					void eventsQuery.refetch();
					void spendQuery.refetch();
					void policiesQuery.refetch();
				}}
				retrying={
					eventsQuery.isFetching ||
					spendQuery.isFetching ||
					policiesQuery.isFetching
				}
			/>
		);
	}

	const spendData = spendQuery.data;
	const activePolicies = policies.filter((policy) => policy.enabled);
	const topTool = spendData.summary[0] ?? null;
	const primaryTotal = spendData.totals[0] ?? null;
	const latestSettlement = events.find((event) => event.status === "settled");

	return (
		<>
			<MetricGrid columns={4} aria-label="Payment summary">
				<MetricItem
					label="Spent"
					emphasis="metric"
					value={
						primaryTotal
							? formatMoney(primaryTotal.totalAmount, primaryTotal.currency)
							: "0"
					}
					description={`${primaryTotal?.settledCount ?? 0} paid tool uses, ${paymentWindowLabel(search.hours).toLowerCase()}`}
				/>
				<MetricItem
					label="Recent events"
					emphasis="metric"
					value={String(events.length)}
					description="Payments asked for, paid and refused"
				/>
				<MetricItem
					label="Budgets in use"
					emphasis="metric"
					value={String(activePolicies.length)}
					description={`${policies.length} budgets set up`}
				/>
				<MetricItem
					label="Latest budget check"
					emphasis="dialog"
					value={
						latestBudget
							? `${formatMoney(latestBudget.projected, latestBudget.currency)} / ${formatMoney(latestBudget.maxAmount, latestBudget.currency)}`
							: "No policy"
					}
					description={
						latestBudget
							? budgetCheckDescription(latestBudget.scope, latestBudget.mode)
							: "No recent budget decision found"
					}
				/>
			</MetricGrid>

			<PaymentsFilters
				search={search}
				onSearchChange={onSearchChange}
				droppedTediFilter={droppedTediFilter}
			/>

			<div className="grid min-w-0 grid-cols-1 gap-4 2xl:grid-cols-[minmax(0,1fr)_18rem]">
				<PaymentEventsTable
					events={events}
					onSelectReceipt={(id) => onSearchChange({ receipt: id })}
					onRequestIncrease={setOverrideEvent}
				/>
				<div className="space-y-4">
					<ToolSpendBreakdown rows={spendData.summary} topTool={topTool} />
					<PaymentManagementTabs
						canManage={canManageBilling}
						budgetPanel={
							<div className="space-y-4">
								<BudgetPoliciesPanel
									policies={policies}
									latestSettlement={latestSettlement}
									canManage={canManageBilling}
									verificationBudget={
										policiesQuery.data?.verificationBudget === true
									}
								/>
								<EffectiveBudgetLookup
									key={JSON.stringify([
										search.app,
										search.tool,
										search.tedi,
										search.network,
									])}
									search={search}
								/>
							</div>
						}
					/>
				</div>
			</div>

			<Sheet
				open={selectedReceiptId !== null}
				onOpenChange={(open) => {
					if (!open) onSearchChange({ receipt: undefined });
				}}
			>
				<SheetContent size="2xl" className="overflow-y-auto">
					<SheetHeader>
						<SheetTitle>Payment receipt</SheetTitle>
						<SheetDescription>
							Settlement, budget, audit, and rationale details.
						</SheetDescription>
					</SheetHeader>
					<div className="space-y-4 px-6 pb-6">
						{receiptQuery.isLoading ? (
							<LoadingArea className="h-64" label="Loading receipt" />
						) : receiptQuery.isError ? (
							<LoadError
								title="Could not load the receipt"
								error={receiptQuery.error}
								onRetry={() => {
									void receiptQuery.refetch();
								}}
								retrying={receiptQuery.isFetching}
							/>
						) : receiptQuery.data ? (
							<ReceiptDetails receipt={receiptQuery.data.receipt} />
						) : (
							<Text tone="secondary">Receipt details are unavailable.</Text>
						)}
					</div>
				</SheetContent>
			</Sheet>

			<BudgetOverrideDialog
				event={overrideEvent}
				onClose={() => setOverrideEvent(null)}
			/>
		</>
	);
}

function PaymentManagementTabs({
	budgetPanel,
	canManage,
}: {
	budgetPanel?: ReactNode;
	canManage: boolean;
}) {
	return (
		<Tabs defaultValue={budgetPanel ? "budgets" : "accounts"}>
			<TabsList aria-label="Payment management" variant="line">
				{budgetPanel && <TabsTrigger value="budgets">Budgets</TabsTrigger>}
				<TabsTrigger value="accounts">Accounts</TabsTrigger>
				<TabsTrigger value="reservations">Reservations</TabsTrigger>
			</TabsList>
			{budgetPanel && <TabsContent value="budgets">{budgetPanel}</TabsContent>}
			<TabsContent value="accounts">
				<PaymentAccountsPanel canRegister={canManage} />
			</TabsContent>
			<TabsContent value="reservations">
				<PaymentReservationsPanel />
			</TabsContent>
		</Tabs>
	);
}

function findLatestBudget(events: McpPaymentEvent[]) {
	for (const event of events) {
		const decision = asRecord(event.budgetDecision);
		if (decision) {
			return {
				projected: asText(decision.projected),
				maxAmount: asText(decision.maxAmount),
				currency: asText(decision.currency),
				scope: asText(decision.scope),
				mode: asText(decision.mode),
			};
		}
	}
	return null;
}
