/**
 * The one question before Stripe opens for a plan with pay-as-you-go: how much
 * AI use may be charged each month, or none. Without an answer, AI on a plan
 * without included credits would stop as soon as the plan starts.
 */

import { useState } from "react";
import { MonthlyCapField } from "@/components/billing-pay-as-you-go";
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

const DEFAULT_LIMIT_EUROS = "50";

export function PlanAiLimitDialog({
	plan,
	pending,
	error,
	onContinue,
	onClose,
}: {
	plan: Pick<CreditPlan, "name" | "includedCredits">;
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
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (pending || invalid) return;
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
							label="Do not charge AI use to this plan; I will buy credit packs or use my own keys"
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
							disabled={pending || invalid}
						>
							Continue to payment
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
