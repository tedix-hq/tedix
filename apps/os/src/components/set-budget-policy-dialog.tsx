import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { McpPaymentPolicyMode } from "@tedix/api-contract/schemas/mcp-payments";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { KumoSelect } from "@/components/kumo/select";
import { mcpPaymentsSetBudgetPolicyMutationOptions } from "@/lib/query-options/billing";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

const WINDOW_ITEMS = [
	{ value: "3600", label: "1 hour" },
	{ value: "86400", label: "1 day" },
	{ value: "604800", label: "7 days" },
	{ value: "2592000", label: "30 days" },
];

const MODE_ITEMS: Array<{ value: McpPaymentPolicyMode; label: string }> = [
	{ value: "enforce", label: "Block payments over budget" },
	{ value: "warn", label: "Allow, but warn" },
];

const AMOUNT_PATTERN = /^(0|[1-9]\d*)(\.\d{1,18})?$/;

export function SetBudgetPolicyDialog({
	open,
	onOpenChange,
	verificationBudget = false,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	verificationBudget?: boolean;
}) {
	const queryClient = useQueryClient();
	const [appSlug, setAppSlug] = useState("");
	const [toolId, setToolId] = useState("");
	const [maxAmount, setMaxAmount] = useState("");
	const [windowSeconds, setWindowSeconds] = useState("86400");
	const [mode, setMode] = useState<McpPaymentPolicyMode>("enforce");
	const setBudget = useMutation({
		...mcpPaymentsSetBudgetPolicyMutationOptions(verificationBudget),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.mcpPaymentsPolicies(),
			});
			closeDialog();
		},
	});

	function closeDialog() {
		setAppSlug("");
		setToolId("");
		setMaxAmount("");
		setWindowSeconds("86400");
		setMode("enforce");
		setBudget.reset();
		onOpenChange(false);
	}

	const amount = maxAmount.trim();
	const amountValid = AMOUNT_PATTERN.test(amount);

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (setBudget.isPending) return;
				if (next) onOpenChange(true);
				else closeDialog();
			}}
		>
			<DialogContent showCloseButton={!setBudget.isPending}>
				<DialogHeader>
					<DialogTitle>Set budget</DialogTitle>
					<DialogDescription>
						{verificationBudget
							? "Set a budget for the Payments test tool."
							: "Limit what paid tools can spend. Leave app and tool empty to cover every paid tool. Setting a budget for the same app and tool again updates it."}
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (setBudget.isPending || !amountValid) return;
						setBudget.mutate({
							appSlug: appSlug.trim() || undefined,
							toolId: toolId.trim() || undefined,
							maxAmount: amount,
							windowSeconds: Number(windowSeconds),
							mode,
						});
					}}
				>
					{!verificationBudget && (
						<>
							<div className="grid gap-2">
								<Label htmlFor="budget-policy-app">App</Label>
								<Input
									id="budget-policy-app"
									aria-label="App"
									value={appSlug}
									onChange={(event) => setAppSlug(event.target.value)}
									placeholder="All apps"
									maxLength={100}
									disabled={setBudget.isPending}
								/>
							</div>
							<div className="grid gap-2">
								<Label htmlFor="budget-policy-tool">Tool</Label>
								<Input
									id="budget-policy-tool"
									aria-label="Tool"
									value={toolId}
									onChange={(event) => setToolId(event.target.value)}
									placeholder="All paid tools"
									maxLength={200}
									disabled={setBudget.isPending}
								/>
							</div>
						</>
					)}
					<div className="grid gap-2">
						<Label htmlFor="budget-policy-amount">Budget (USDC)</Label>
						<Input
							id="budget-policy-amount"
							aria-label="Budget (USDC)"
							inputMode="decimal"
							value={maxAmount}
							onChange={(event) => setMaxAmount(event.target.value)}
							placeholder="10.00"
							disabled={setBudget.isPending}
						/>
					</div>
					<KumoSelect
						id="budget-policy-window"
						label="Period"
						value={windowSeconds}
						items={WINDOW_ITEMS}
						onValueChange={(value) => {
							if (value) setWindowSeconds(value);
						}}
						disabled={setBudget.isPending}
					/>
					<KumoSelect
						id="budget-policy-mode"
						label="When over budget"
						value={mode}
						items={MODE_ITEMS}
						onValueChange={(value) => {
							if (value) setMode(value);
						}}
						disabled={setBudget.isPending}
					/>
					{setBudget.isError && (
						<Alert variant="destructive">
							<AlertTitle>Budget not saved</AlertTitle>
							<AlertDescription>
								{errorMessage(
									setBudget.error,
									"The budget could not be saved. Try again.",
								)}
							</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={setBudget.isPending}
							onClick={closeDialog}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							loading={setBudget.isPending}
							disabled={!amountValid}
						>
							Save budget
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
