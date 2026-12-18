import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { UsageResets } from "@tedix/api-contract/schemas/billing-credits";
import { BillingCard, BillingCardSkeleton } from "@/components/billing-card";
import { formatResetDate } from "@/components/billing-credit-usage";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	billingOverviewQueryOptions,
	billingUsageResetsQueryOptions,
} from "@/lib/query-options/billing";

const HISTORY_LABELS: Record<UsageResets["history"][number]["kind"], string> = {
	received: "Reset received",
	used: "Reset used",
	expired: "Reset expired",
};

/**
 * Usage limit resets the organization received from Tedix. An owner or admin
 * uses one to restore the month's included credits; none is used on its own.
 */
export function BillingLimitResets({
	platformAdmin = false,
}: {
	platformAdmin?: boolean;
}) {
	const resets = useQuery(billingUsageResetsQueryOptions());
	const queryClient = useQueryClient();
	const use = useMutation({
		mutationFn: () => osApi.billing.useUsageReset({}),
		onSuccess: async (result) => {
			queryClient.setQueryData(
				billingUsageResetsQueryOptions().queryKey,
				result.resets,
			);
			await queryClient.invalidateQueries({
				queryKey: billingOverviewQueryOptions().queryKey,
			});
		},
		onError: () =>
			queryClient.invalidateQueries({
				queryKey: billingUsageResetsQueryOptions().queryKey,
			}),
	});
	const [confirming, setConfirming] = useState(false);
	// Kept from when the dialog opened, so its text does not change after use.
	const [confirmExpiresAt, setConfirmExpiresAt] = useState("");
	const available = resets.data?.available ?? [];
	// The API lists available resets oldest first and uses that one.
	const oldest = available[0];
	const availableHeadingId = useId();
	const historyHeadingId = useId();
	return (
		<BillingCard
			title="Limit resets"
			description="A reset gives your organization this month's included credits again and sets every tedi's and member's usage back to 0. Credit packs already used stay used. Resets are never used automatically."
			actions={platformAdmin ? <GrantUsageReset /> : undefined}
		>
			{resets.isPending ? (
				<BillingCardSkeleton label="Loading limit resets" />
			) : resets.isError ? (
				<LoadError
					title="Limit resets could not be loaded"
					error={resets.error}
					onRetry={() => void resets.refetch()}
				/>
			) : (
				<div className="grid gap-6">
					<section className="grid gap-3" aria-labelledby={availableHeadingId}>
						<Text
							as="h3"
							id={availableHeadingId}
							role="section"
							weight="semibold"
							tone="strong"
						>
							Available ({available.length})
						</Text>
						{available.length === 0 ? (
							<Text tone="secondary">
								No resets right now. When you get one, it shows up here with its
								expiry date.
							</Text>
						) : (
							<>
								<ul className="grid gap-2">
									{available.map((reset) => (
										<li
											key={reset.id}
											className="flex flex-wrap items-center justify-between gap-2"
										>
											<Text>
												Expires {formatResetDate(reset.expiresAt, true)}
											</Text>
											{reset.reason && (
												<Text tone="secondary">{reset.reason}</Text>
											)}
										</li>
									))}
								</ul>
								<div>
									<Button
										disabled={use.isPending}
										loading={use.isPending}
										onClick={() => {
											use.reset();
											setConfirmExpiresAt(oldest?.expiresAt ?? "");
											setConfirming(true);
										}}
									>
										Use reset
									</Button>
								</div>
							</>
						)}
						<ConfirmDialog
							open={confirming}
							onOpenChange={setConfirming}
							title="Use a limit reset?"
							description={`This uses your oldest reset, which expires ${formatResetDate(confirmExpiresAt, true)}. It gives back this month's included credits and sets every tedi's and member's usage to 0. Credit packs already used stay used. This cannot be undone.`}
							confirmLabel="Use reset"
							pendingLabel="Using reset…"
							retryLabel="Try again"
							isPending={use.isPending}
							error={use.isError ? use.error : undefined}
							onConfirm={() =>
								use.mutate(undefined, {
									onSuccess: () => setConfirming(false),
								})
							}
						/>
						{use.isError && !confirming && (
							<Text tone="error">
								{errorMessage(use.error, "The reset could not be used")}
							</Text>
						)}
						{use.isSuccess && (
							<Text tone="success">
								Reset used. This month's included credits are available again.
							</Text>
						)}
					</section>
					<section className="grid gap-3" aria-labelledby={historyHeadingId}>
						<Text
							as="h3"
							id={historyHeadingId}
							role="section"
							weight="semibold"
							tone="strong"
						>
							History
						</Text>
						{resets.data.history.length === 0 ? (
							<Text tone="secondary">No resets in the past 30 days.</Text>
						) : (
							<ul className="grid gap-2">
								{resets.data.history.map((event) => (
									<li
										key={`${event.kind}:${event.resetId}`}
										className="flex flex-wrap items-center justify-between gap-2"
									>
										<Text>{HISTORY_LABELS[event.kind]}</Text>
										<Text tone="secondary">
											{formatResetDate(event.at, true)}
										</Text>
									</li>
								))}
							</ul>
						)}
					</section>
				</div>
			)}
		</BillingCard>
	);
}

function defaultExpiry(): string {
	const date = new Date(Date.now() + 30 * 86_400_000);
	return date.toISOString().slice(0, 10);
}

/** Today as YYYY-MM-DD in UTC, the earliest day a reset can still be used. */
function todayUtc(): string {
	return new Date().toISOString().slice(0, 10);
}

/** Tedix platform admins: give this organization one reset with an expiry. */
function GrantUsageReset() {
	const [open, setOpen] = useState(false);
	const [expires, setExpires] = useState(defaultExpiry);
	const [reason, setReason] = useState("");
	const expiresId = useId();
	const reasonId = useId();
	const minExpiry = todayUtc();
	// YYYY-MM-DD strings compare in date order.
	const expiryValid = expires !== "" && expires >= minExpiry;
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: () =>
			osApi.billing.grantUsageReset({
				// The reset lasts through the chosen day, UTC.
				expiresAt: `${expires}T23:59:59.000Z`,
				reason: reason.trim() || undefined,
			}),
		onSuccess: (result) => {
			queryClient.setQueryData(
				billingUsageResetsQueryOptions().queryKey,
				result,
			);
			setOpen(false);
		},
	});
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (mutation.isPending) return;
				if (next) {
					mutation.reset();
					setExpires(defaultExpiry());
					setReason("");
				}
				setOpen(next);
			}}
		>
			<DialogTrigger render={<Button variant="outline" />}>
				Grant reset
			</DialogTrigger>
			<DialogContent>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (!expiryValid) return;
						mutation.mutate();
					}}
				>
					<DialogHeader>
						<DialogTitle>Grant a limit reset</DialogTitle>
						<DialogDescription>
							Gives this organization one reset. Its owners and admins can use
							it until it expires to get this month's included credits back.
						</DialogDescription>
					</DialogHeader>
					<div className="grid gap-2">
						<Label htmlFor={expiresId}>Expires after</Label>
						<Input
							id={expiresId}
							type="date"
							required
							min={minExpiry}
							value={expires}
							onChange={(event) => setExpires(event.target.value)}
						/>
					</div>
					<div className="grid gap-2">
						<Label htmlFor={reasonId}>Reason (optional)</Label>
						<Input
							id={reasonId}
							value={reason}
							maxLength={500}
							onChange={(event) => setReason(event.target.value)}
						/>
					</div>
					{mutation.isError && (
						<Text tone="error">
							{errorMessage(mutation.error, "The reset could not be granted")}
						</Text>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={mutation.isPending}
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={mutation.isPending || !expiryValid}
							loading={mutation.isPending}
						>
							Grant reset
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
