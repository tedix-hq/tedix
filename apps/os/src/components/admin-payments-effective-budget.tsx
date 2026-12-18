import { useMutation, useQuery } from "@tanstack/react-query";
import {
	type McpPaymentEvent,
	type McpPaymentPolicy,
	PAYMENT_NETWORK_PATTERN,
} from "@tedix/api-contract/schemas/mcp-payments";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { useState } from "react";
import {
	asText,
	formatDuration,
	formatMoney,
	policyModeLabels,
} from "@/components/admin-payments-format";
import { PolicyStat } from "@/components/admin-payments-shared";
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
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { LoadingArea } from "@/components/loading-area";
import {
	type AdminPaymentsSearch,
	paymentsTediFilter,
} from "@/lib/admin-payments-search";
import { errorMessage } from "@/lib/orpc-error";
import {
	mcpPaymentsEffectivePolicyQueryOptions,
	mcpPaymentsRequestBudgetOverrideMutationOptions,
} from "@/lib/query-options/billing";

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
export function EffectiveBudgetLookup({
	search,
}: {
	search: AdminPaymentsSearch;
}) {
	const [form, setForm] = useState({
		appSlug: search.app ?? "",
		toolId: search.tool ?? "",
		tediId: paymentsTediFilter(search) ?? "",
		network: search.network ?? "",
	});
	const draft = {
		appSlug: form.appSlug.trim(),
		toolId: form.toolId.trim(),
		tediId: form.tediId.trim(),
		network: form.network.trim(),
	};
	const tediInvalid = draft.tediId !== "" && !UUID_TEXT.test(draft.tediId);
	const networkInvalid = !PAYMENT_NETWORK_PATTERN.test(draft.network);
	const valid =
		Boolean(draft.appSlug && draft.toolId) && !tediInvalid && !networkInvalid;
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
								maxLength={name === "network" ? 100 : 200}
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
					{draft.network !== "" && networkInvalid && (
						<Text role="label" tone="warning">
							Enter a network ID such as solana:devnet or eip155:8453.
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
				<PolicyStat label="Mode" value={policyModeLabels[policy.mode]} />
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

const overrideStatusLabels: Record<
	"pending" | "approved" | "rejected" | "cancelled" | "expired",
	string
> = {
	pending: "It is waiting for review.",
	approved: "It was approved.",
	rejected: "It was declined.",
	cancelled: "It was cancelled.",
	expired: "It expired before anyone reviewed it.",
};

export function BudgetOverrideDialog({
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
										: `A request for this payment already exists. ${overrideStatusLabels[request.data.status]}`}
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
										<AlertDescription>
											{errorMessage(
												request.error,
												"Could not send the request. Try again.",
											)}
										</AlertDescription>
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
