/**
 * The one question before Stripe opens for a plan with pay-as-you-go: how much
 * AI use may be charged each month, or none. Without an answer, AI on a plan
 * without included credits would stop as soon as the plan starts. It also names
 * the amount due today, from the same prices and quantities Checkout uses.
 */

import type {
	CheckoutPreview,
	SelfServeCheckoutPlanSchema,
} from "@tedix/api-contract/schemas/billing";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { MonthlyCapField } from "@/components/billing-pay-as-you-go";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Radio } from "@/components/kumo/radio";
import { Text } from "@/components/kumo/text";
import {
	CREDIT_VALUE_MICROS,
	type CreditPlan,
	parseEuroCapMicros,
} from "@/lib/billing-credits";
import { formatBillingAmount } from "@/lib/billing-price";
import { formatCurrencyMinorUnits, formatNameList } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";

const DEFAULT_LIMIT_EUROS = "50";

const count = (quantity: number, one: string, many: string) =>
	`${quantity} ${quantity === 1 ? one : many}`;

/** "Due today: €15.00 for 1 active agent (My Tedi)." */
function dueTodayText(preview: CheckoutPreview): string {
	const amount = formatCurrencyMinorUnits(
		preview.dueTodayMinor,
		preview.currency,
	);
	const parts = preview.lines.flatMap(({ kind, quantity, amountMinor }) => {
		if (amountMinor === 0) return [];
		if (kind === "plan") return [`the ${preview.planName} plan`];
		if (kind === "builder_seat")
			return [count(quantity, "builder", "builders")];
		const agents = count(quantity, "active agent", "active agents");
		return [
			preview.activeAgents.length
				? `${agents} (${formatNameList(preview.activeAgents)})`
				: agents,
		];
	});
	return parts.length
		? `Due today: ${amount} for ${formatNameList(parts)}.`
		: `Due today: ${amount}.`;
}

export function PlanAiLimitDialog({
	tier,
	plan,
	trial,
	pending,
	error,
	onContinue,
	onClose,
}: {
	tier: (typeof SelfServeCheckoutPlanSchema.options)[number];
	plan: Pick<CreditPlan, "name" | "includedCredits">;
	trial: boolean;
	pending: boolean;
	error: string | null;
	/** The monthly limit in EUR micros, or null not to charge AI use. */
	onContinue: (monthlyCapMicros: number | null) => void;
	onClose: () => void;
}) {
	const [choice, setChoice] = useState<"limit" | "none">("limit");
	const [limit, setLimit] = useState(DEFAULT_LIMIT_EUROS);
	const limitMicros = parseEuroCapMicros(limit);
	const invalid = choice === "limit" && limitMicros === null;
	const creditPrice = formatBillingAmount(CREDIT_VALUE_MICROS, "eur");
	const preview = useQuery(
		osQuery.billing.previewCheckout.queryOptions({
			input: { tier },
			staleTime: 0,
		}),
	);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !pending) onClose();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>AI use on the {plan.name} plan</DialogTitle>
					<DialogDescription>
						{plan.includedCredits === 0
							? "This plan includes no AI credits. Choose how you want to pay for AI."
							: "Choose what happens when the plan's included credits are used up."}
						{trial && " Unused trial credits end when your plan starts."}
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (pending || invalid || !preview.isSuccess) return;
						onContinue(choice === "limit" ? limitMicros : null);
					}}
				>
					<Radio.Group<"limit" | "none">
						legend="How do you want to pay for AI?"
						appearance="card"
						value={choice}
						onValueChange={setChoice}
						disabled={pending}
					>
						<Radio.Item
							value="limit"
							label="Charge AI use up to a monthly limit"
							description={`AI is charged as you use it, at ${creditPrice} per credit, up to the limit you set.`}
						/>
						<Radio.Item
							value="none"
							label="Keep pay-as-you-go off"
							description="The payment page still lists pay-as-you-go credits. Nothing is charged for them unless you turn pay-as-you-go on later."
						/>
					</Radio.Group>
					{choice === "limit" && (
						<MonthlyCapField
							id="plan-ai-limit"
							label="Monthly limit for AI use (EUR)"
							value={limit}
							onChange={setLimit}
							disabled={pending}
							describe={(credits) =>
								`Up to ${credits} credits a month, for AI and other work that uses credits. You can change this in Billing > Limits.`
							}
						/>
					)}
					{choice === "none" && plan.includedCredits === 0 && (
						<Text>
							With pay-as-you-go off, paying for this plan won’t restart AI
							replies by itself. You’ll need enough credit pack credits or your
							own AI provider set up for chat. You can also turn on
							pay-as-you-go later in Billing &gt; Limits.
						</Text>
					)}
					{preview.isSuccess ? (
						<Text weight="medium">
							{`${dueTodayText(preview.data)} ${
								!preview.data.payAsYouGo
									? ""
									: choice === "limit"
										? "AI use is charged on top, up to your limit."
										: "AI use is not charged to this plan."
							}`.trim()}
						</Text>
					) : preview.isError ? (
						<LoadError
							title="The amount due today could not be loaded"
							error={preview.error}
							onRetry={() => void preview.refetch()}
						/>
					) : (
						<Text tone="secondary">Working out the amount due today…</Text>
					)}
					{error && (
						<div role="alert">
							<Text tone="error">{error}</Text>
						</div>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={pending}
							onClick={onClose}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							loading={pending}
							disabled={pending || invalid || !preview.isSuccess}
						>
							Continue to payment
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
