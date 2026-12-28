import {
	type BillingCatalogPlan,
	type BillingOverview,
} from "@tedix/api-contract/schemas/billing";
import { useQuery } from "@tanstack/react-query";
import { BillingCard, BillingCardSkeleton } from "@/components/billing-card";
import { formatResetDate } from "@/components/billing-credit-usage";
import { BillingDataTable } from "@/components/billing-table";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { type CreditPlan } from "@/lib/billing-credits";
import { formatBillingAmount } from "@/lib/billing-price";
import { osQuery } from "@/lib/os-query-options";

export function planPrice(plan: CreditPlan) {
	return plan.priceMicros === 0
		? "Free"
		: `${formatBillingAmount(plan.priceMicros, plan.currency)} a month`;
}

/** "€49 a month organization fee", "€10 a month for each builder", … */
export function catalogPlanPrices({ currency, pricing }: BillingCatalogPlan) {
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

export function freeRolesNote(plans: BillingCatalogPlan[]) {
	const roles = [...new Set(plans.flatMap((plan) => plan.pricing.freeRoles))];
	if (roles.length === 0) return null;
	const names = roles.map((role) => FREE_ROLE_NAMES[role]);
	const listed =
		names.length === 1
			? names[0]!
			: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
	return `${listed.charAt(0).toUpperCase()}${listed.slice(1)} are free.`;
}

export function ActiveAgentsCard({
	agents,
}: {
	agents: BillingOverview["agents"];
}) {
	const agentWord = agents.activeCount === 1 ? "agent" : "agents";
	return (
		<BillingCard
			title="Active agents this period"
			description={
				agents.unitPriceMicros > 0
					? "Each tedi or connected agent that did work in this period is billed at the plan's price per agent."
					: "Tedis and connected agents that did work in this period."
			}
			bodyClassName="grid gap-3 p-0"
		>
			<div className="grid gap-1">
				<Text weight="medium">
					{agents.activeCount} {agentWord}
					{agents.unitPriceMicros > 0 &&
						` × ${formatBillingAmount(agents.unitPriceMicros, agents.currency)} = ${formatBillingAmount(agents.amountMicros, agents.currency)}`}
				</Text>
				{agents.unitPriceMicros === 0 && (
					<Text tone="secondary">Agents cost nothing extra on this plan.</Text>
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

export function PaymentDetails({
	openPortal,
	pending,
}: {
	openPortal: () => void;
	pending: boolean;
}) {
	const details = useQuery(osQuery.billing.getPaymentDetails.queryOptions({}));
	return (
		<div className="grid min-w-0 content-start gap-tedix-section">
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
