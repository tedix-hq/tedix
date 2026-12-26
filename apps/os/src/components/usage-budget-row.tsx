import type { WorkBudgetEnvelopeProjectionSchema } from "@tedix/api-contract/schemas/work-readiness";
import type * as z from "zod";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { BudgetScopeLink } from "@/components/usage-budget-scope-link";
import { formatNumber, formatUsdMicros } from "@/lib/format";

type BudgetProjection = z.infer<typeof WorkBudgetEnvelopeProjectionSchema>;
export type BudgetEnvelope = BudgetProjection["envelope"];

const creditAmount = (micros: number) =>
	formatNumber(micros / 1_000_000, { maximumFractionDigits: 1 });

/** One budget on the Usage page: its scope, state, spending and Edit action. */
export function BudgetRow({
	budget: { envelope, committedMicros, availableMicros },
	scopeName,
	onEdit,
}: {
	budget: BudgetProjection;
	scopeName?: string;
	/** Omit when the viewer cannot change budgets. */
	onEdit?: (envelope: BudgetEnvelope) => void;
}) {
	return (
		<li className="flex min-w-0 items-center justify-between gap-3 px-4 py-3">
			<div className="grid min-w-0 flex-1 gap-1 break-words">
				<Text as="span">
					<BudgetScopeLink
						scopeType={envelope.scopeType}
						scopeId={envelope.scopeId}
						scopeName={scopeName}
					/>
				</Text>
				<div className="flex flex-wrap items-center gap-2">
					{envelope.enabled ? null : <Badge variant="outline">Off</Badge>}
					<Badge variant={availableMicros <= 0 ? "error" : "outline"}>
						{availableMicros > 0
							? "Available"
							: envelope.mode === "alert"
								? "Over limit"
								: "Used up"}
					</Badge>
					<Text as="span" role="label" tone="secondary">
						{envelope.currency === "credits"
							? `${creditAmount(committedMicros)} of ${creditAmount(envelope.limitMicros)} credits spent`
							: `${formatUsdMicros(committedMicros)} spent · ${formatUsdMicros(availableMicros)} left`}
					</Text>
				</div>
				{envelope.currency === "credits" ? (
					<Text as="p" role="caption" tone="secondary">
						{envelope.mode === "alert"
							? "Owners are told at 80% and 100%; spending continues past the limit."
							: "Tool runs and model calls stop at the limit; owners are told at 80% and asked to raise it at 100%."}
					</Text>
				) : null}
			</div>
			{onEdit && envelope.scopeType !== "objective" ? (
				<Button size="sm" variant="outline" onClick={() => onEdit(envelope)}>
					Edit
				</Button>
			) : null}
		</li>
	);
}
