import { Plus } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type {
	McpPaymentEvent,
	McpPaymentPolicy,
} from "@tedix/api-contract/schemas/mcp-payments";
import { useState } from "react";
import {
	formatDuration,
	formatMoney,
	policyModeLabels,
} from "@/components/admin-payments-format";
import {
	PaymentTediName,
	PolicyStat,
} from "@/components/admin-payments-shared";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Empty, EmptyDescription } from "@/components/kumo/empty";
import { Text } from "@/components/kumo/text";
import { SetBudgetPolicyDialog } from "@/components/set-budget-policy-dialog";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { mcpPaymentsDisablePolicyMutationOptions } from "@/lib/query-options/billing";

export function BudgetPoliciesPanel({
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
	const [confirmingPolicy, setConfirmingPolicy] =
		useState<McpPaymentPolicy | null>(null);
	const [confirmOpen, setConfirmOpen] = useState(false);
	const disablePolicy = useMutation({
		...mcpPaymentsDisablePolicyMutationOptions(verificationBudget),
		onSuccess: () => {
			setConfirmOpen(false);
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.mcpPaymentsPolicies(),
			});
		},
	});
	const confirmingTool = confirmingPolicy?.toolId ?? "All paid tools";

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
										<Text
											weight="medium"
											truncate
											title={policy.toolId ?? undefined}
										>
											{policy.toolId ?? "All paid tools"}
										</Text>
										<Text role="label" tone="secondary" truncate>
											{policy.appSlug ?? "All apps"}
											{policy.tediId ? (
												<>
													{" · "}
													<PaymentTediName tediId={policy.tediId} />
												</>
											) : null}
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
									<PolicyStat
										label="Mode"
										value={policyModeLabels[policy.mode]}
									/>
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
										aria-label={`Disable budget for ${policy.toolId ?? "all paid tools"}`}
										onClick={() => {
											disablePolicy.reset();
											setConfirmingPolicy(policy);
											setConfirmOpen(true);
										}}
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
			<ConfirmDialog
				open={confirmOpen}
				onOpenChange={setConfirmOpen}
				title={`Disable the budget for ${confirmingTool}?`}
				description={`${confirmingTool} will no longer be held to this spending limit.`}
				confirmLabel="Disable budget"
				pendingLabel="Disabling…"
				retryLabel="Try again"
				destructive
				isPending={disablePolicy.isPending}
				error={
					disablePolicy.isError
						? errorMessage(
								disablePolicy.error,
								"The budget could not be disabled. Try again.",
							)
						: null
				}
				onConfirm={() => {
					if (confirmingPolicy)
						disablePolicy.mutate({ id: confirmingPolicy.id });
				}}
			/>
		</Card>
	);
}
