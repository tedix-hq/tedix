import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { agentHarnessName as providerName } from "@tedix/api-contract/utils/agent-harness-name";
import { formatCount, formatUsd } from "@/lib/format";
import { groupBy, totals } from "./data";

export function ModelBreakdown({ rows }: { rows: AgentUsage["groups"] }) {
	const basisLabels: Record<string, string> = {
		metered_rate: "Metered estimate",
		subscription_share: "Subscription estimate",
		subscription_estimate: "Recorded plan estimate",
		provider_receipt: "Provider receipt",
		no_agent_turn: "Agent turn did not start",
	};
	return (
		<ul className="divide-y divide-kumo-hairline type-tedix-body">
			{Array.from(
				groupBy(rows, (row) => providerName(row.harness)),
				([provider, groups]) => {
					const model = totals(groups);
					return (
						<li key={provider} className="grid gap-1 py-3">
							<strong>{provider}</strong>
							<span>
								{formatCount(model.runs)} runs · {formatUsd(model.cost)}
							</span>
							{model.tokens !== null && (
								<span>
									{formatCount(model.input)} input · {formatCount(model.cached)}{" "}
									cached · {formatCount(model.output)} output
								</span>
							)}
							{Array.from(
								groupBy(groups, (group) => group.basis),
								([basis, group]) => (
									<span key={String(basis)} className="text-kumo-subtle">
										{basis ? (basisLabels[basis] ?? basis) : "Unpriced"} ·{" "}
										{formatCount(totals(group).runs)} runs{" "}
										{basis && `· ${formatUsd(totals(group).cost)}`}
									</span>
								),
							)}
						</li>
					);
				},
			)}
		</ul>
	);
}
