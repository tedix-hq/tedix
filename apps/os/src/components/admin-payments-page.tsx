import { formatDateTime as formatOsDateTime } from "@/lib/time";
import { formatNumber } from "@/lib/format";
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

import { LoadingArea } from "@/components/loading-area";
import { SetBudgetPolicyDialog } from "@/components/set-budget-policy-dialog";
import { ListSkeleton } from "@/components/list-skeleton";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import { RestrictedNotice } from "@/components/restricted-notice";
import {
	type UseQueryResult,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type {
	McpPaymentEvent,
	McpPaymentPolicy,
} from "@tedix/api-contract/schemas/mcp-payments";
import {
	CheckCircle,
	Clock,
	Plus,
	Receipt,
	XCircle,
} from "@phosphor-icons/react";
import { type ReactNode, useContext, useMemo, useState } from "react";
import { isImeComposing } from "@/lib/keyboard";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Empty, EmptyDescription } from "@/components/kumo/empty";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Textarea } from "@/components/kumo/textarea";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import {
	Collection,
	PageSection,
	PageToolbar,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { Skeleton } from "@/components/kumo/skeleton";
import { Surface } from "@/components/kumo/surface";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import {
	type AdminPaymentsSearch,
	PAYMENT_EVENTS_LIMIT,
	paymentsEventsInput,
	paymentsPoliciesInput,
	paymentsSummaryInput,
	paymentsTediFilter,
	type PaymentStatusFilter,
	type PaymentWindowHours,
} from "@/lib/admin-payments-search";
import {
	mcpPaymentsAccountsQueryOptions,
	mcpPaymentsDisablePolicyMutationOptions,
	mcpPaymentsEffectivePolicyQueryOptions,
	mcpPaymentsEventsQueryOptions,
	mcpPaymentsPoliciesQueryOptions,
	mcpPaymentsReceiptQueryOptions,
	mcpPaymentsRegisterAccountMutationOptions,
	mcpPaymentsRequestBudgetOverrideMutationOptions,
	mcpPaymentsReservationsQueryOptions,
	mcpPaymentsSpendSummaryQueryOptions,
} from "@/lib/query-options/billing";
import { osQueryKeys } from "@/lib/os-query-options";

import { OsIdentityContext } from "@/lib/os-identity-context";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { asRecord } from "@tedix/api-contract/utils/is-record";

const PAYMENT_EVENTS_PAGE_SIZE = 15;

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
							? `${latestBudget.scope} ${latestBudget.mode} budget`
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
									key={`${search.app ?? ""}:${search.tool ?? ""}:${search.tedi ?? ""}`}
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

/**
 * Filters commit to the URL — the free-text fields hold a local draft and
 * commit on blur or Enter so each keystroke does not rewrite history and
 * re-run the route loader.
 */
function PaymentsFilters({
	search,
	onSearchChange,
	droppedTediFilter,
}: {
	search: AdminPaymentsSearch;
	onSearchChange: (next: Partial<AdminPaymentsSearch>) => void;
	droppedTediFilter: boolean;
}) {
	const activeFilterCount = [
		search.status !== "all",
		Boolean(search.app),
		Boolean(search.tool),
		Boolean(search.tedi),
	].filter(Boolean).length;
	const [mobileFiltersOpen, setMobileFiltersOpen] = useState(
		() => activeFilterCount > 0,
	);
	const filterSummary = `Spend summary: ${paymentWindowLabel(search.hours)} · ${paymentStatusLabel(search.status)}${activeFilterCount > 0 ? ` · ${activeFilterCount} active` : ""}`;

	return (
		<PageSection>
			<ResponsiveFormSurface
				collapse="mobile"
				className="md:hidden"
				title="Filters"
				description={filterSummary}
				mobileOpen={mobileFiltersOpen}
				onMobileOpenChange={setMobileFiltersOpen}
			>
				<PaymentFilterControls
					idPrefix="mobile-"
					search={search}
					onSearchChange={onSearchChange}
					droppedTediFilter={droppedTediFilter}
				/>
			</ResponsiveFormSurface>

			<SectionHeader className="max-md:hidden">
				<SectionHeading>
					<SectionTitle>Filters</SectionTitle>
					<SectionDescription>
						Filter payments by status, app, tool or agent. The spending period
						changes only the totals above.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<Surface tier="panel" className="hidden p-3 md:block">
				<PaymentFilterControls
					idPrefix=""
					search={search}
					onSearchChange={onSearchChange}
					droppedTediFilter={droppedTediFilter}
				/>
			</Surface>
		</PageSection>
	);
}

function PaymentFilterControls({
	idPrefix,
	search,
	onSearchChange,
	droppedTediFilter,
}: {
	idPrefix: string;
	search: AdminPaymentsSearch;
	onSearchChange: (next: Partial<AdminPaymentsSearch>) => void;
	droppedTediFilter: boolean;
}) {
	return (
		<PageToolbar
			appearance="inline"
			className="grid grid-cols-1 items-start sm:grid-cols-2 lg:grid-cols-5 xl:grid xl:items-start"
		>
			<div className="min-w-0 space-y-1.5">
				<Label htmlFor={`${idPrefix}payment-time-window`}>
					Spending period
				</Label>
				<Select
					value={String(search.hours)}
					onValueChange={(value) =>
						onSearchChange({
							hours: Number(value) as PaymentWindowHours,
						})
					}
				>
					<SelectTrigger
						id={`${idPrefix}payment-time-window`}
						className="w-full"
					>
						<SelectValue>{paymentWindowLabel(search.hours)}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="24">Last 24 hours</SelectItem>
						<SelectItem value="168">Last 7 days</SelectItem>
						<SelectItem value="720">Last 30 days</SelectItem>
						<SelectItem value="2160">Last 90 days</SelectItem>
					</SelectContent>
				</Select>
			</div>
			<div className="min-w-0 space-y-1.5">
				<Label htmlFor={`${idPrefix}payment-status`}>Status</Label>
				<Select
					value={search.status}
					onValueChange={(value) =>
						onSearchChange({ status: value as PaymentStatusFilter })
					}
				>
					<SelectTrigger id={`${idPrefix}payment-status`} className="w-full">
						<SelectValue>{paymentStatusLabel(search.status)}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="all">All statuses</SelectItem>
						<SelectItem value="required">Required</SelectItem>
						<SelectItem value="settled">Settled</SelectItem>
						<SelectItem value="rejected">Rejected</SelectItem>
					</SelectContent>
				</Select>
			</div>
			<DraftFilterField
				id={`${idPrefix}payment-app`}
				label="App"
				placeholder="App name"
				value={search.app ?? ""}
				onCommit={(value) => onSearchChange({ app: value || undefined })}
			/>
			<DraftFilterField
				id={`${idPrefix}payment-tool`}
				label="Tool"
				placeholder="Tool name"
				value={search.tool ?? ""}
				onCommit={(value) => onSearchChange({ tool: value || undefined })}
			/>
			<DraftFilterField
				id={`${idPrefix}payment-tedi`}
				label="Agent"
				placeholder="Agent ID"
				value={search.tedi ?? ""}
				onCommit={(value) => onSearchChange({ tedi: value || undefined })}
				hint={
					droppedTediFilter
						? "This is not a valid agent ID, so the filter was not applied."
						: undefined
				}
			/>
		</PageToolbar>
	);
}

function paymentWindowLabel(hours: PaymentWindowHours) {
	if (hours === 24) return "Last 24 hours";
	if (hours === 168) return "Last 7 days";
	if (hours === 720) return "Last 30 days";
	return "Last 90 days";
}

function paymentStatusLabel(status: PaymentStatusFilter) {
	if (status === "all") return "All statuses";
	return status.charAt(0).toUpperCase() + status.slice(1);
}

function DraftFilterField({
	id,
	label,
	placeholder,
	value,
	onCommit,
	hint,
}: {
	id: string;
	label: string;
	placeholder: string;
	value: string;
	onCommit: (value: string) => void;
	hint?: string;
}) {
	const [draft, setDraft] = useState(value);
	// Re-sync when the URL changes underneath (back/forward, shared link).
	const [lastValue, setLastValue] = useState(value);
	if (value !== lastValue) {
		setLastValue(value);
		setDraft(value);
	}
	const commit = () => {
		const trimmed = draft.trim();
		if (trimmed !== value) onCommit(trimmed);
	};
	return (
		<div className="min-w-0 space-y-1.5">
			<Label htmlFor={id}>{label}</Label>
			<Input
				id={id}
				aria-label={label}
				value={draft}
				onChange={(event) => setDraft(event.target.value)}
				onBlur={commit}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !isImeComposing(event)) commit();
				}}
				placeholder={placeholder}
			/>
			{hint && (
				<Text role="label" tone="warning">
					{hint}
				</Text>
			)}
		</div>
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

function PaymentList<Row extends { id: string }>({
	query,
	name,
	emptyMessage,
	renderRow,
}: {
	query: UseQueryResult<Row[], Error>;
	name: string;
	emptyMessage: string;
	renderRow: (row: Row) => ReactNode;
}) {
	if (query.isPending) {
		return <LoadingArea className="h-24" label={`Loading ${name}`} size="sm" />;
	}
	if (query.isError) {
		return (
			<LoadError
				title={`Could not load ${name}`}
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	if (query.data.length === 0) {
		return (
			<Empty appearance="inline">
				<EmptyDescription>{emptyMessage}</EmptyDescription>
			</Empty>
		);
	}
	return (
		<Collection appearance="inline" aria-label={name}>
			{query.data.map((row) => (
				<li key={row.id} className="space-y-1 py-3">
					{renderRow(row)}
				</li>
			))}
		</Collection>
	);
}

function PaymentAccountsPanel({ canRegister }: { canRegister: boolean }) {
	const accounts = useQuery({
		...mcpPaymentsAccountsQueryOptions(),
		select: (data) => data.accounts,
	});
	const [dialogOpen, setDialogOpen] = useState(false);

	return (
		<Card>
			<CardHeader>
				<CardTitle>TedixPay accounts</CardTitle>
				<CardDescription>
					Payment accounts across this organization.
				</CardDescription>
				{canRegister && (
					<Button
						type="button"
						size="sm"
						variant="outline"
						className="w-fit"
						onClick={() => setDialogOpen(true)}
					>
						<Plus className="mr-1.5 h-3.5 w-3.5" />
						Register account
					</Button>
				)}
			</CardHeader>
			<CardContent>
				<PaymentList
					query={accounts}
					name="payment accounts"
					emptyMessage="No TedixPay accounts have been registered."
					renderRow={(account) => (
						<>
							<div className="flex items-start justify-between gap-2">
								<Text weight="medium" className="wrap-anywhere">
									{account.label}
								</Text>
								<Badge variant="outline" className="capitalize">
									{account.status}
								</Badge>
							</div>
							<Text role="label" tone="secondary" className="wrap-anywhere">
								{[
									account.appSlug,
									account.tediId && `Agent ${shortId(account.tediId)}`,
								]
									.filter(Boolean)
									.join(" · ") || "Organization"}
							</Text>
							<Text role="label" tone="secondary" className="wrap-anywhere">
								{account.asset} · {account.network}
							</Text>
							<Text role="label" className="wrap-anywhere">
								{account.publicAddress}
							</Text>
						</>
					)}
				/>
			</CardContent>
			{canRegister && (
				<RegisterPaymentAccountDialog
					open={dialogOpen}
					onOpenChange={setDialogOpen}
				/>
			)}
		</Card>
	);
}

const ACCOUNT_FIELDS = [
	{ name: "label", label: "Account name", maxLength: 120 },
	{ name: "publicAddress", label: "Public address", maxLength: 200 },
	{ name: "network", label: "Network", maxLength: 100 },
	{ name: "asset", label: "Asset", maxLength: 32 },
] as const;

const EMPTY_ACCOUNT_FORM = {
	label: "",
	publicAddress: "",
	network: "solana-devnet",
	asset: "USDC",
};

function RegisterPaymentAccountDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const [form, setForm] = useState(EMPTY_ACCOUNT_FORM);
	const registerAccount = useMutation({
		...mcpPaymentsRegisterAccountMutationOptions(),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: mcpPaymentsAccountsQueryOptions().queryKey,
			});
			setForm(EMPTY_ACCOUNT_FORM);
			onOpenChange(false);
		},
	});
	const input = {
		label: form.label.trim(),
		publicAddress: form.publicAddress.trim(),
		network: form.network.trim(),
		asset: form.asset.trim(),
	};
	const valid = Object.values(input).every(Boolean);

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (registerAccount.isPending) return;
				if (!next) registerAccount.reset();
				onOpenChange(next);
			}}
		>
			<DialogContent showCloseButton={!registerAccount.isPending}>
				<DialogHeader>
					<DialogTitle>Register account</DialogTitle>
					<DialogDescription>
						Register a test account for this organization using a public
						address. A matching address, network, and asset updates the existing
						organization account to the test configuration.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (valid && !registerAccount.isPending)
							registerAccount.mutate(input);
					}}
				>
					{ACCOUNT_FIELDS.map(({ name, label, maxLength }) => (
						<div key={name} className="grid gap-2">
							<Label htmlFor={`register-payment-${name}`}>{label}</Label>
							<Input
								id={`register-payment-${name}`}
								value={form[name]}
								maxLength={maxLength}
								required
								disabled={registerAccount.isPending}
								onChange={(event) =>
									setForm({ ...form, [name]: event.target.value })
								}
							/>
						</div>
					))}
					{registerAccount.isError && (
						<Alert variant="destructive">
							<AlertDescription>
								{registerAccount.error.message}
							</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="submit"
							loading={registerAccount.isPending}
							disabled={!valid}
						>
							Register account
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function PaymentReservationsPanel() {
	const reservations = useQuery({
		...mcpPaymentsReservationsQueryOptions(),
		select: (data) => data.reservations,
	});

	return (
		<Card>
			<CardHeader>
				<CardTitle>TedixPay reservations</CardTitle>
				<CardDescription>
					Recent reservations across this organization.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<PaymentList
					query={reservations}
					name="payment reservations"
					emptyMessage="No TedixPay reservations have been recorded."
					renderRow={(reservation) => (
						<>
							<div className="flex items-start justify-between gap-2">
								<Text weight="medium" className="wrap-anywhere">
									{reservation.toolId}
								</Text>
								<Badge variant="outline" className="capitalize">
									{reservation.status}
								</Badge>
							</div>
							<Text role="label" tone="secondary" className="wrap-anywhere">
								{reservation.appSlug} · {reservation.network}
							</Text>
							<Text role="label" className="wrap-anywhere">
								{reservation.amount} {reservation.currency ?? reservation.asset}
							</Text>
							<Text role="label" tone="secondary">
								Expiry {formatDateTime(reservation.expiresAt)}
							</Text>
						</>
					)}
				/>
			</CardContent>
		</Card>
	);
}

function BudgetPoliciesPanel({
	policies,
	latestSettlement,
	canManage = true,
	verificationBudget = false,
}: {
	policies: McpPaymentPolicy[];
	latestSettlement: McpPaymentEvent | undefined;
	canManage?: boolean;
	verificationBudget?: boolean;
}) {
	const queryClient = useQueryClient();
	const [dialogOpen, setDialogOpen] = useState(false);
	const disablePolicy = useMutation({
		...mcpPaymentsDisablePolicyMutationOptions(verificationBudget),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.mcpPaymentsPolicies(),
			});
		},
	});
	const disablingId = disablePolicy.isPending
		? disablePolicy.variables?.id
		: undefined;

	return (
		<Card>
			<CardHeader>
				<CardTitle>Budget policies</CardTitle>
				<CardDescription>
					{verificationBudget
						? "Practice setting and disabling the test budget."
						: "Spending limits enforced before a paid tool runs."}
				</CardDescription>
				{canManage || verificationBudget ? (
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="mt-2 w-fit"
						onClick={() => setDialogOpen(true)}
					>
						<Plus className="mr-1.5 h-3.5 w-3.5" />
						Set budget
					</Button>
				) : null}
			</CardHeader>
			<CardContent>
				{disablePolicy.isError ? (
					<Alert variant="destructive" className="mb-3">
						<AlertDescription>
							Budget not disabled: {disablePolicy.error.message}
						</AlertDescription>
					</Alert>
				) : null}
				{policies.length === 0 ? (
					<Empty appearance="inline">
						<EmptyDescription>
							No managed payment policies match these filters.
						</EmptyDescription>
					</Empty>
				) : (
					<div className="space-y-3">
						{policies.map((policy) => (
							<div
								key={policy.id}
								data-testid="payment-budget-policy"
								className="space-y-2 border-b pb-3 last:border-b-0 last:pb-0"
							>
								<div className="flex items-start justify-between gap-3">
									<div className="min-w-0">
										<Text weight="medium" truncate>
											{policy.toolId ?? "All paid tools"}
										</Text>
										<Text role="label" tone="secondary" truncate>
											{policy.appSlug ?? "All apps"}
											{policy.tediId ? ` · ${shortId(policy.tediId)}` : ""}
										</Text>
									</div>
									<Badge variant={policy.enabled ? "success" : "outline"}>
										{policy.enabled ? "Active" : "Disabled"}
									</Badge>
								</div>
								<div className="grid grid-cols-2 gap-2">
									<PolicyStat
										label="Window"
										value={`${formatDuration(policy.windowSeconds)}`}
									/>
									<PolicyStat label="Mode" value={policy.mode} />
									<PolicyStat
										label="Budget"
										value={formatMoney(policy.maxAmount, policy.currency)}
									/>
									<PolicyStat label="Network" value={policy.network} />
								</div>
								{(canManage || verificationBudget) && policy.enabled ? (
									<Button
										type="button"
										variant="outline"
										size="sm"
										loading={disablingId === policy.id}
										disabled={disablePolicy.isPending}
										aria-label={`Disable budget for ${policy.toolId ?? "all paid tools"}`}
										onClick={() => disablePolicy.mutate({ id: policy.id })}
									>
										Disable
									</Button>
								) : null}
							</div>
						))}
					</div>
				)}
				{latestSettlement ? (
					<Text role="label" tone="secondary" className="mt-4">
						Latest settlement:{" "}
						{formatMoney(latestSettlement.amount, latestSettlement.currency)}{" "}
						for {latestSettlement.toolId}.
					</Text>
				) : null}
			</CardContent>
			<SetBudgetPolicyDialog
				open={dialogOpen}
				onOpenChange={setDialogOpen}
				verificationBudget={verificationBudget}
			/>
		</Card>
	);
}

function PolicyStat({ label, value }: { label: string; value: string }) {
	return (
		<div>
			<Text role="label" tone="secondary">
				{label}
			</Text>
			<Text role="label" weight="medium" truncate>
				{value}
			</Text>
		</div>
	);
}

function PaymentEventsTable({
	events,
	onSelectReceipt,
	onRequestIncrease,
}: {
	events: McpPaymentEvent[];
	onSelectReceipt: (id: string) => void;
	onRequestIncrease: (event: McpPaymentEvent) => void;
}) {
	const [visibleCount, setVisibleCount] = useState(PAYMENT_EVENTS_PAGE_SIZE);
	const visibleEvents = events.slice(0, visibleCount);
	const showingCount = visibleEvents.length;
	const hasMoreEvents = showingCount < events.length;

	return (
		<ListLayout>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Payment events</SectionTitle>
					<SectionDescription>
						Latest events across all dates, up to {PAYMENT_EVENTS_LIMIT} events.
						The spending period does not change this list.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<Collection aria-label="Payment events" className="lg:hidden">
				{events.length === 0 ? (
					<li>
						<Empty
							appearance="inline"
							title="No payment events"
							description="No payment events match these filters."
						/>
					</li>
				) : (
					visibleEvents.map((event) => (
						<li key={event.id}>
							<article className="space-y-3 p-3">
								<header className="flex min-w-0 items-start justify-between gap-3">
									<div className="min-w-0">
										<Text weight="medium" className="break-words">
											{event.toolId}
										</Text>
										<Text role="label" tone="secondary" className="break-words">
											{event.appSlug}
											{event.tediId ? ` · ${shortId(event.tediId)}` : ""}
										</Text>
									</div>
									<StatusBadge event={event} />
								</header>
								<dl className="grid grid-cols-2 gap-x-4 gap-y-2">
									<div className="min-w-0">
										<dt className="text-kumo-subtle type-tedix-label">
											Amount
										</dt>
										<dd className="mt-0.5 text-kumo-default type-tedix-body">
											{formatMoney(event.amount, event.currency)}
											<span className="block break-words text-kumo-subtle type-tedix-label">
												{event.network}
											</span>
										</dd>
									</div>
									<div className="min-w-0">
										<dt className="text-kumo-subtle type-tedix-label">
											Budget
										</dt>
										<dd className="mt-1">
											<BudgetBadge event={event} />
										</dd>
									</div>
								</dl>
								<footer className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-kumo-hairline border-t pt-2">
									<time dateTime={event.createdAt}>
										<Text as="span" role="label" tone="secondary">
											{formatDateTime(event.createdAt)}
										</Text>
									</time>
									{event.settled ? (
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => onSelectReceipt(event.id)}
										>
											<Receipt className="mr-1.5 h-3.5 w-3.5" />
											View receipt
										</Button>
									) : isBudgetRejection(event) ? (
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => onRequestIncrease(event)}
										>
											Request increase
										</Button>
									) : null}
								</footer>
							</article>
						</li>
					))
				)}
			</Collection>
			<Surface tier="panel" className="hidden overflow-hidden lg:block">
				<Table scrollLabel="Payment events">
					<TableHeader>
						<TableRow>
							<TableHead>Time</TableHead>
							<TableHead>Status</TableHead>
							<TableHead>Tool</TableHead>
							<TableHead>Amount</TableHead>
							<TableHead>Budget</TableHead>
							<TableHead className="text-right">Action</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{events.length === 0 ? (
							<TableRow>
								<TableCell
									colSpan={6}
									className="h-28 text-center text-kumo-subtle"
								>
									No payment events match these filters.
								</TableCell>
							</TableRow>
						) : (
							visibleEvents.map((event) => (
								<TableRow key={event.id}>
									<TableCell className="whitespace-nowrap text-kumo-subtle">
										{formatDateTime(event.createdAt)}
									</TableCell>
									<TableCell>
										<StatusBadge event={event} />
									</TableCell>
									<TableCell className="min-w-56">
										<Text weight="medium">{event.toolId}</Text>
										<Text role="label" tone="secondary">
											{event.appSlug}
											{event.tediId ? ` · ${shortId(event.tediId)}` : ""}
										</Text>
									</TableCell>
									<TableCell className="whitespace-nowrap">
										{formatMoney(event.amount, event.currency)}
										<Text role="label" tone="secondary">
											{event.network}
										</Text>
									</TableCell>
									<TableCell>
										<BudgetBadge event={event} />
									</TableCell>
									<TableCell className="text-right">
										{event.settled ? (
											<Button
												type="button"
												variant="outline"
												size="sm"
												onClick={() => onSelectReceipt(event.id)}
											>
												<Receipt className="mr-1.5 h-3.5 w-3.5" />
												View
											</Button>
										) : isBudgetRejection(event) ? (
											<Button
												type="button"
												variant="outline"
												size="sm"
												onClick={() => onRequestIncrease(event)}
											>
												Request increase
											</Button>
										) : (
											<Text as="span" role="label" tone="secondary">
												-
											</Text>
										)}
									</TableCell>
								</TableRow>
							))
						)}
					</TableBody>
				</Table>
			</Surface>
			{events.length > 0 ? (
				<div className="flex min-h-11 items-center justify-between gap-3 border-kumo-hairline border-t pt-3">
					<Text role="label" tone="secondary">
						Showing {showingCount} of {events.length} events
					</Text>
					{hasMoreEvents ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() =>
								setVisibleCount((count) => count + PAYMENT_EVENTS_PAGE_SIZE)
							}
						>
							Show more
						</Button>
					) : null}
				</div>
			) : null}
		</ListLayout>
	);
}

/** Only a budget refusal tied to an agent can become an increase request. */
function isBudgetRejection(event: McpPaymentEvent) {
	return (
		event.status === "rejected" &&
		Boolean(event.tediId) &&
		asRecord(event.budgetDecision)?.reason === "budget_exceeded"
	);
}

const UUID_TEXT =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type EffectiveTarget = {
	appSlug: string;
	toolId: string;
	tediId?: string;
	network: string;
};

/**
 * Shows which active budget applies to one paid tool: the agent-specific
 * budget wins over the app or tool budget, which wins over the
 * organization-wide one. Starts from the page filters.
 */
function EffectiveBudgetLookup({ search }: { search: AdminPaymentsSearch }) {
	const [form, setForm] = useState({
		appSlug: search.app ?? "",
		toolId: search.tool ?? "",
		tediId: paymentsTediFilter(search) ?? "",
		network: "solana-devnet",
	});
	const draft = {
		appSlug: form.appSlug.trim(),
		toolId: form.toolId.trim(),
		tediId: form.tediId.trim(),
		network: form.network.trim(),
	};
	const tediInvalid = draft.tediId !== "" && !UUID_TEXT.test(draft.tediId);
	const valid =
		Boolean(draft.appSlug && draft.toolId && draft.network) && !tediInvalid;
	const [target, setTarget] = useState<EffectiveTarget | null>(() =>
		valid ? toTarget(draft) : null,
	);

	return (
		<Card>
			<CardHeader>
				<CardTitle>Effective budget</CardTitle>
				<CardDescription>
					Check which active budget applies when an agent uses a paid tool.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				<form
					className="grid gap-3"
					aria-label="Effective budget lookup"
					onSubmit={(event) => {
						event.preventDefault();
						if (valid) setTarget(toTarget(draft));
					}}
				>
					{(
						[
							["appSlug", "App", "App name"],
							["toolId", "Tool", "Tool name"],
							["tediId", "Agent (optional)", "Agent ID"],
							["network", "Network", "Network"],
						] as const
					).map(([name, label, placeholder]) => (
						<div key={name} className="grid gap-1.5">
							<Label htmlFor={`effective-budget-${name}`}>{label}</Label>
							<Input
								id={`effective-budget-${name}`}
								value={form[name]}
								placeholder={placeholder}
								maxLength={200}
								onChange={(event) =>
									setForm({ ...form, [name]: event.target.value })
								}
							/>
						</div>
					))}
					{tediInvalid && (
						<Text role="label" tone="warning">
							Enter a full agent ID or leave it empty.
						</Text>
					)}
					<Button
						type="submit"
						variant="outline"
						size="sm"
						className="w-fit"
						disabled={!valid}
					>
						Check budget
					</Button>
				</form>
				{target && <EffectivePolicyResult target={target} />}
			</CardContent>
		</Card>
	);
}

function toTarget(draft: {
	appSlug: string;
	toolId: string;
	tediId: string;
	network: string;
}): EffectiveTarget {
	return {
		appSlug: draft.appSlug,
		toolId: draft.toolId,
		network: draft.network,
		...(draft.tediId ? { tediId: draft.tediId } : {}),
	};
}

function EffectivePolicyResult({
	target,
	currency,
}: {
	target: EffectiveTarget;
	currency?: string;
}) {
	const query = useQuery(
		mcpPaymentsEffectivePolicyQueryOptions({
			...target,
			...(currency ? { currency } : {}),
		}),
	);
	if (query.isPending) {
		return (
			<LoadingArea
				className="h-16"
				label="Loading effective budget"
				size="sm"
			/>
		);
	}
	if (query.isError) {
		return (
			<LoadError
				title="Could not load the effective budget"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	const policy = query.data.policy;
	if (!policy) {
		return (
			<Surface className="p-3" aria-label="Effective budget result">
				<Text weight="medium">No active budget applies</Text>
				<Text role="label" tone="secondary">
					No budget matches {target.toolId} in {target.appSlug} on{" "}
					{target.network}.
				</Text>
			</Surface>
		);
	}
	return (
		<Surface className="space-y-2 p-3" aria-label="Effective budget result">
			<div className="flex items-start justify-between gap-3">
				<Text weight="medium">
					{formatMoney(policy.maxAmount, policy.currency)} every{" "}
					{formatDuration(policy.windowSeconds)}
				</Text>
				<Badge variant="outline">{policyScopeLabel(policy)}</Badge>
			</div>
			<div className="grid grid-cols-2 gap-2">
				<PolicyStat label="Mode" value={policy.mode} />
				<PolicyStat
					label="Per payment"
					value={
						policy.maxTransactionAmount
							? formatMoney(policy.maxTransactionAmount, policy.currency)
							: "No limit"
					}
				/>
			</div>
		</Surface>
	);
}

function policyScopeLabel(policy: McpPaymentPolicy) {
	if (policy.tediId) return "This agent";
	if (policy.toolId) return "This tool";
	if (policy.appSlug) return "This app";
	return "Organization";
}

function BudgetOverrideDialog({
	event,
	onClose,
}: {
	event: McpPaymentEvent | null;
	onClose: () => void;
}) {
	const [reason, setReason] = useState("");
	const request = useMutation(
		mcpPaymentsRequestBudgetOverrideMutationOptions(),
	);
	const decision = asRecord(event?.budgetDecision);
	const trimmed = reason.trim();
	const close = () => {
		if (request.isPending) return;
		request.reset();
		setReason("");
		onClose();
	};

	return (
		<Dialog
			open={event !== null}
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent showCloseButton={!request.isPending}>
				<DialogHeader>
					<DialogTitle>Request a budget increase</DialogTitle>
					<DialogDescription>
						Ask for review of this refused payment. Approving the request does
						not change the budget: raise the matching budget before the agent
						tries again.
					</DialogDescription>
				</DialogHeader>
				{event && (
					<div className="grid gap-4">
						<div className="grid grid-cols-2 gap-2">
							<PolicyStat label="Tool" value={event.toolId} />
							<PolicyStat label="App" value={event.appSlug} />
							<PolicyStat
								label="Amount"
								value={formatMoney(event.amount, event.currency)}
							/>
							<PolicyStat
								label="Spent with this payment / budget"
								value={`${asText(decision?.projected) || "-"} / ${asText(decision?.maxAmount) || "-"}`}
							/>
						</div>
						<div className="grid gap-1.5">
							<Text role="label" tone="secondary">
								Budget that applies now
							</Text>
							<EffectivePolicyResult
								target={{
									appSlug: event.appSlug,
									toolId: event.toolId,
									network: event.network,
									...(event.tediId ? { tediId: event.tediId } : {}),
								}}
								currency={event.currency ?? undefined}
							/>
						</div>
						{request.isSuccess ? (
							<Alert>
								<AlertDescription>
									{request.data.created
										? "Request sent. It is waiting for review."
										: `A request for this payment already exists (${request.data.status}).`}
								</AlertDescription>
							</Alert>
						) : (
							<form
								className="grid gap-3"
								onSubmit={(submitEvent) => {
									submitEvent.preventDefault();
									if (trimmed && !request.isPending)
										request.mutate({
											rejectedEventId: event.id,
											reason: trimmed,
										});
								}}
							>
								<div className="grid gap-1.5">
									<Label htmlFor="budget-override-reason">
										Why is more budget needed?
									</Label>
									<Textarea
										id="budget-override-reason"
										value={reason}
										maxLength={1000}
										disabled={request.isPending}
										onChange={(changeEvent) =>
											setReason(changeEvent.target.value)
										}
									/>
								</div>
								{request.isError && (
									<Alert variant="destructive">
										<AlertDescription>{request.error.message}</AlertDescription>
									</Alert>
								)}
								<DialogFooter>
									<Button
										type="submit"
										loading={request.isPending}
										disabled={!trimmed}
									>
										Send request
									</Button>
								</DialogFooter>
							</form>
						)}
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}

function ToolSpendBreakdown({
	rows,
	topTool,
}: {
	rows: Array<{
		appSlug: string;
		toolId: string;
		currency: string | null;
		network: string;
		settledCount: number;
		totalAmount: number;
	}>;
	topTool: {
		appSlug: string;
		toolId: string;
		totalAmount: number;
		currency: string | null;
		settledCount: number;
	} | null;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Tool spend</CardTitle>
				<CardDescription>Money spent, grouped by paid tool.</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				{topTool ? (
					<Surface className="p-3">
						<Text role="label" tone="secondary">
							Top paid tool
						</Text>
						<Text weight="medium" truncate className="mt-1">
							{topTool.toolId}
						</Text>
						<Text tone="secondary" className="mt-1">
							{formatMoney(topTool.totalAmount, topTool.currency)} across{" "}
							{topTool.settledCount} calls
						</Text>
					</Surface>
				) : null}

				<div className="space-y-3">
					{rows.length === 0 ? (
						<Empty appearance="inline">
							<EmptyDescription>
								No settled spend in this window.
							</EmptyDescription>
						</Empty>
					) : (
						rows.map((row) => (
							<div
								key={`${row.appSlug}:${row.toolId}:${row.network}`}
								className="space-y-1 border-b pb-3 last:border-b-0 last:pb-0"
							>
								<div className="flex items-center justify-between gap-3">
									<div className="min-w-0">
										<Text weight="medium" truncate>
											{row.toolId}
										</Text>
										<Text role="label" tone="secondary">
											{row.appSlug} · {row.network}
										</Text>
									</div>
									<div className="text-right">
										<Text weight="medium">
											{formatMoney(row.totalAmount, row.currency)}
										</Text>
										<Text role="label" tone="secondary">
											{row.settledCount} calls
										</Text>
									</div>
								</div>
							</div>
						))
					)}
				</div>
			</CardContent>
		</Card>
	);
}

function ReceiptDetails({ receipt }: { receipt: McpPaymentEvent }) {
	const budgetDecision = asRecord(receipt.budgetDecision);
	const budgetPolicy = asRecord(receipt.budgetPolicy);

	return (
		<div className="space-y-4">
			<div className="grid gap-3 sm:grid-cols-2">
				<Detail label="Receipt id" value={receipt.id} />
				<Detail label="Requirement" value={receipt.requirementId} />
				<Detail label="Tool" value={receipt.toolId} />
				<Detail
					label="Amount"
					value={formatMoney(receipt.amount, receipt.currency)}
				/>
				<Detail label="Network" value={receipt.network} />
				<Detail label="Created" value={formatDateTime(receipt.createdAt)} />
				<Detail label="Audit event" value={receipt.auditEventId ?? "-"} />
				<Detail label="Rationale" value={receipt.rationaleRecordId ?? "-"} />
			</div>

			<JsonBlock title="Budget Policy" value={budgetPolicy} />
			<JsonBlock title="Budget Decision" value={budgetDecision} />
			<JsonBlock title="Payment Response" value={receipt.paymentResponse} />
		</div>
	);
}

function Detail({ label, value }: { label: string; value: string }) {
	return (
		<Surface className="p-3">
			<Text role="label" tone="secondary">
				{label}
			</Text>
			<Text weight="medium" className="mt-1 break-all">
				{value}
			</Text>
		</Surface>
	);
}

function JsonBlock({
	title,
	value,
}: {
	title: string;
	value: Record<string, unknown> | null;
}) {
	return (
		<div className="space-y-2">
			<Text weight="medium">{title}</Text>
			<pre className="max-h-56 overflow-auto rounded-lg bg-kumo-fill p-3 text-xs">
				{value ? JSON.stringify(value, null, 2) : "null"}
			</pre>
		</div>
	);
}

function StatusBadge({ event }: { event: McpPaymentEvent }): ReactNode {
	if (event.status === "settled") {
		return (
			<Badge variant="success" className="gap-1">
				<CheckCircle className="h-3 w-3" />
				Settled
			</Badge>
		);
	}
	if (event.status === "rejected") {
		return (
			<Badge variant="error" className="gap-1">
				<XCircle className="h-3 w-3" />
				Rejected
			</Badge>
		);
	}
	return (
		<Badge variant="outline" className="gap-1">
			<Clock className="h-3 w-3" />
			Required
		</Badge>
	);
}

function BudgetBadge({ event }: { event: McpPaymentEvent }): ReactNode {
	const decision = asRecord(event.budgetDecision);
	if (decision) {
		return decision.allowed === false ? (
			<Badge variant="error">Denied</Badge>
		) : (
			<Badge variant="success">Allowed</Badge>
		);
	}
	return event.budgetPolicy ? (
		<Badge variant="outline">Policy</Badge>
	) : (
		<Text as="span" role="label" tone="secondary">
			-
		</Text>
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

function asText(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function formatMoney(amount: number | string, currency: string | null) {
	const numeric = typeof amount === "number" ? amount : Number(amount);
	const unit = currency ?? "USDC";
	if (!Number.isFinite(numeric)) return "—";
	return `${formatNumber(numeric, {
		minimumFractionDigits: numeric < 1 ? 2 : 0,
		maximumFractionDigits: 6,
	})} ${unit}`;
}

function formatDateTime(value: string) {
	return formatOsDateTime(new Date(value.replace(" ", "T")), {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function formatDuration(seconds: number) {
	if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
	if (seconds % 3600 === 0) return `${seconds / 3600}h`;
	return `${Math.round(seconds / 60)}m`;
}

function shortId(value: string) {
	return `${value.slice(0, 8)}...`;
}
