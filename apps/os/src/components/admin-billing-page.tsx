import { CostDrilldownPanel } from "@/components/cost-drilldown-panel";
import { CreditRuns } from "@/components/credit-runs";
import { CloudflarePlatformCosts } from "@/components/cloudflare-platform-costs";
import { BillingCreditUsage } from "@/components/billing-credit-usage";
import { BillingCard, BillingCardSkeleton } from "@/components/billing-card";
import { BillingDailyUsage } from "@/components/billing-daily-usage";
import { BillingMetersCard } from "@/components/billing-meters";
import { RestrictedNotice } from "@/components/restricted-notice";
import { OS_COPY } from "@/shared/os-copy";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle, Info } from "@phosphor-icons/react";
import {
	lazy,
	Suspense,
	useContext,
	useEffect,
	useState,
	type ReactNode,
} from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { PageShell } from "@/components/kumo/page-shell";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import type {
	AdminBillingSection,
	BillingCheckoutState,
} from "@/lib/admin-billing-search";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";
import { osQueryKeys } from "@/lib/os-query-options";

import { orpcErrorCode } from "@/lib/orpc-error";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { isLocalSession } from "@/lib/local-inference";

const BillingCreditCaps = lazy(() =>
	import("@/components/billing-credit-caps").then((module) => ({
		default: module.BillingCreditCaps,
	})),
);

const BillingLimitResets = lazy(() =>
	import("@/components/billing-limit-resets").then((module) => ({
		default: module.BillingLimitResets,
	})),
);

const BillingTopUpSection = lazy(() =>
	import("@/components/billing-top-up-section").then((module) => ({
		default: module.BillingTopUpSection,
	})),
);

const SubscriptionSection = lazy(() =>
	import("@/components/billing-subscription-section").then((mod) => ({
		default: mod.SubscriptionSection,
	})),
);

const BillingDocumentsSection = lazy(() =>
	import("@/components/billing-subscription-section").then((mod) => ({
		default: mod.BillingDocumentsSection,
	})),
);

const BillingPayAsYouGoSection = lazy(() =>
	import("@/components/billing-pay-as-you-go").then((mod) => ({
		default: mod.BillingPayAsYouGoSection,
	})),
);

function BillingPagePending({ title = "This month" }: { title?: string }) {
	return (
		<BillingCard title={title}>
			<BillingCardSkeleton label="Loading billing" />
		</BillingCard>
	);
}

function BillingRestricted() {
	return (
		<RestrictedNotice
			title="Only organization owners can manage billing"
			description="Ask an owner to review usage, plans, or the subscription."
		/>
	);
}

function BillingShell({
	agent = false,
	tabs,
	children,
}: {
	agent?: boolean;
	tabs?: ReactNode;
	children: ReactNode;
}) {
	return (
		<PageShell
			title={OS_COPY.navigation.billing}
			description={
				agent
					? "Review the organization’s credit balance and usage."
					: "See your plan and credits, buy more credits, set spending limits and download invoices."
			}
			tabs={tabs}
		>
			{children}
		</PageShell>
	);
}

export function AdminBillingPage({
	checkout,
	section,
	onSectionChange,
	onClearCheckout,
}: {
	checkout?: BillingCheckoutState;
	section: AdminBillingSection;
	onSectionChange: (section: AdminBillingSection) => void;
	onClearCheckout: () => void;
}) {
	const context = useOsOperationalContext();
	const identity = useContext(OsIdentityContext);
	const agent = identity?.agentSession === true;

	if (isLocalSession()) return null;
	if (agent) {
		return (
			<AdminBillingBody
				readOnly
				ledgerOrganizationId={identity?.agentOrganizationId}
				section="overview"
				onSectionChange={onSectionChange}
				onClearCheckout={onClearCheckout}
			/>
		);
	}
	if (context.isPending) {
		return (
			<BillingShell>
				<BillingPagePending />
			</BillingShell>
		);
	}
	if (context.isError || !context.data) {
		return (
			<BillingShell>
				<LoadError
					title="Billing is unavailable"
					error={context.error}
					onRetry={() => {
						void context.refetch();
					}}
					retrying={context.isFetching}
				/>
			</BillingShell>
		);
	}
	if (!context.data.authority.permissions.includes("billing:manage")) {
		return (
			<BillingShell>
				<BillingRestricted />
			</BillingShell>
		);
	}
	return (
		<AdminBillingBody
			platformAdmin={context.data.authority.permissions.includes(
				"platform:admin",
			)}
			checkout={checkout}
			section={section}
			onSectionChange={onSectionChange}
			onClearCheckout={onClearCheckout}
		/>
	);
}

const CHECKOUT_NOTICES: Record<
	BillingCheckoutState,
	{ title: string; description: string }
> = {
	"topup-success": {
		title: "Credit pack payment complete",
		description:
			"Payment confirmed. The credits appear once processing finishes; the balance refreshes automatically.",
	},
	"topup-cancelled": {
		title: "Credit pack checkout cancelled",
		description: "No credits were purchased.",
	},
	success: {
		title: "Checkout complete",
		description:
			"Checkout confirmed. Your subscription refreshes once processing finishes, usually within a few seconds. A monthly AI limit you chose starts with it. If you chose none and the plan includes no AI credits, buy a credit pack, turn on pay-as-you-go or add your own API key to use AI.",
	},
	cancelled: {
		title: "Checkout cancelled",
		description: "Nothing changed. You can restart checkout below.",
	},
};

function CheckoutNotice({ state }: { state: BillingCheckoutState }) {
	const notice = CHECKOUT_NOTICES[state];
	const Icon =
		state === "success" || state === "topup-success" ? CheckCircle : Info;
	return (
		<Alert>
			<Icon aria-hidden />
			<AlertTitle>{notice.title}</AlertTitle>
			<AlertDescription>{notice.description}</AlertDescription>
		</Alert>
	);
}

function AdminBillingBody({
	readOnly = false,
	platformAdmin = false,
	ledgerOrganizationId,
	checkout,
	section,
	onSectionChange,
	onClearCheckout,
}: {
	readOnly?: boolean;
	platformAdmin?: boolean;
	ledgerOrganizationId?: string;
	checkout?: BillingCheckoutState;
	section: AdminBillingSection;
	onSectionChange: (section: AdminBillingSection) => void;
	onClearCheckout: () => void;
}) {
	const queryClient = useQueryClient();
	const overview = useQuery({
		...billingOverviewQueryOptions(),
		staleTime: 30_000,
		refetchInterval: 60_000,
	});
	// Capture the handshake before clearing the URL so the notice survives the
	// replace navigation that removes ?checkout=.
	const [checkoutNotice] = useState(checkout);
	useEffect(() => {
		if (!checkout) return;
		if (checkout === "success" || checkout === "topup-success") {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.billingOverview(),
			});
		}
		onClearCheckout();
	}, [checkout, onClearCheckout, queryClient]);

	if (overview.isPending) {
		return (
			<BillingShell agent={readOnly}>
				<BillingPagePending />
			</BillingShell>
		);
	}
	// The API answers NOT_FOUND only when the organization has no credit pool.
	// Plans, packs, limits and invoices all need that account, so show the
	// daily-use card, which explains the missing account on its own.
	if (overview.isError && orpcErrorCode(overview.error) === "NOT_FOUND") {
		return (
			<BillingShell agent={readOnly}>
				<BillingDailyUsage />
			</BillingShell>
		);
	}
	if (overview.isError) {
		return (
			<BillingShell agent={readOnly}>
				<LoadError
					title="Billing could not be loaded"
					error={overview.error}
					onRetry={() => void overview.refetch()}
					retrying={overview.isFetching}
				/>
			</BillingShell>
		);
	}

	const creditUsage = (
		<BillingCreditUsage
			overview={overview.data}
			onAddCredits={readOnly ? undefined : onSectionChange}
		/>
	);
	const creditOverview = (
		<>
			<BillingDailyUsage
				noneIncluded={overview.data.credits.includedCredits === 0}
				trial={overview.data.account.status === "trial"}
			/>
			<BillingMetersCard meters={overview.data.credits.meters} />
		</>
	);
	if (readOnly) {
		return (
			<BillingShell agent>
				{creditUsage}
				{creditOverview}
				{ledgerOrganizationId && (
					<CostDrilldownPanel ledgerOrganizationId={ledgerOrganizationId} />
				)}
			</BillingShell>
		);
	}

	return (
		<Tabs
			value={section}
			onValueChange={(value) => onSectionChange(value as AdminBillingSection)}
		>
			<BillingShell
				tabs={
					<TabsList aria-label="Billing sections" variant="line">
						<TabsTrigger value="overview">Overview</TabsTrigger>
						<TabsTrigger value="plan">Plan</TabsTrigger>
						<TabsTrigger value="credit-packs">Credit packs</TabsTrigger>
						<TabsTrigger value="limits">Limits</TabsTrigger>
						<TabsTrigger value="limit-resets">Limit resets</TabsTrigger>
						<TabsTrigger value="invoices">Invoices</TabsTrigger>
					</TabsList>
				}
			>
				{checkoutNotice && <CheckoutNotice state={checkoutNotice} />}
				<TabsContent value="overview" className="space-y-8">
					{creditUsage}
					<CreditRuns />
					{creditOverview}
					<Collapsible>
						<CollapsibleDefaultTrigger>Cost details</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<div className="space-y-8 pt-3">
								<CostDrilldownPanel />
								<CloudflarePlatformCosts />
							</div>
						</CollapsibleDefaultContent>
					</Collapsible>
				</TabsContent>
				<TabsContent value="plan">
					<Suspense fallback={<BillingPagePending title="Current plan" />}>
						<SubscriptionSection
							overview={overview.data}
							onAddCredits={onSectionChange}
						/>
					</Suspense>
				</TabsContent>
				<TabsContent value="credit-packs">
					<Suspense fallback={<BillingPagePending title="Buy credit packs" />}>
						<BillingTopUpSection
							isTest={overview.data.stripeEnvironment === "test"}
						/>
					</Suspense>
				</TabsContent>
				<TabsContent value="limits" className="space-y-8">
					<Suspense fallback={<BillingPagePending title="Pay-as-you-go" />}>
						<BillingPayAsYouGoSection
							payAsYouGo={overview.data.credits.payAsYouGo}
						/>
						<BillingCreditCaps credits={overview.data.credits} />
					</Suspense>
				</TabsContent>
				<TabsContent value="limit-resets">
					<Suspense fallback={<BillingPagePending title="Limit resets" />}>
						<BillingLimitResets
							platformAdmin={platformAdmin}
							trial={overview.data.account.status === "trial"}
						/>
					</Suspense>
				</TabsContent>
				<TabsContent value="invoices">
					<Suspense fallback={<BillingPagePending title="Invoices" />}>
						<BillingDocumentsSection
							isTest={overview.data.stripeEnvironment === "test"}
						/>
					</Suspense>
				</TabsContent>
			</BillingShell>
		</Tabs>
	);
}
