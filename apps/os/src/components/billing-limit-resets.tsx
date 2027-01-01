import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useId, useState } from "react";
import type { UsageResets } from "@tedix/api-contract/schemas/billing-credits";
import { BillingCard, BillingCardSkeleton } from "@/components/billing-card";
import { formatResetDate } from "@/lib/credit-period";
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
import { toast } from "@/components/kumo/toast";
import {
	OperationPicker,
	type PickerStatus,
} from "@/components/operation-picker";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { organizationListQueryOptions } from "@/lib/query-options/admin";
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
	trial = false,
}: {
	/** A trial has trial credits, not a month's included credits. */
	trial?: boolean;
	platformAdmin?: boolean;
}) {
	const resets = useQuery(billingUsageResetsQueryOptions());
	const queryClient = useQueryClient();
	const use = useMutation({
		mutationFn: () => osApi.billing.useUsageReset({}),
		onSuccess: async (result) => {
			if (!("resets" in result)) return;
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
	const included = trial
		? "your trial credits"
		: "this month's included credits";
	return (
		<BillingCard
			title="Limit resets"
			description={`A reset gives your organization ${included} again and sets every tedi's and member's usage back to 0. Credit packs already used stay used. Resets are never used automatically.`}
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
								No resets right now. Tedix gives them out: to ask for one,
								choose Get help. A reset shows up here with its expiry date.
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
							description={`This uses your oldest reset, which expires ${formatResetDate(confirmExpiresAt, true)}. It gives back ${included} and sets every tedi's and member's credit usage to 0. The monthly tool-run count and allowance stay the same. Credit packs already used stay used. This cannot be undone.`}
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
								Reset used.{" "}
								{trial ? "Your trial credits" : "This month's included credits"}{" "}
								are available again.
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

const ORGANIZATION_PAGE = 100;

/** Every organization by name, for platform admins; all pages, since the picker filters here. */
function useOrganizationOptions() {
	const first = useQuery(organizationListQueryOptions(ORGANIZATION_PAGE, 0));
	const total = first.data?.pagination.total ?? 0;
	const rest = useQueries({
		queries: Array.from(
			{ length: Math.max(0, Math.ceil(total / ORGANIZATION_PAGE) - 1) },
			(_, index) =>
				organizationListQueryOptions(
					ORGANIZATION_PAGE,
					(index + 1) * ORGANIZATION_PAGE,
				),
		),
	});
	const pages = [first, ...rest];
	const status: PickerStatus = pages.some((page) => page.isError)
		? "error"
		: pages.some((page) => page.isPending)
			? "loading"
			: "ready";
	const names = new Map(
		status === "ready"
			? pages
					.flatMap((page) => page.data?.data ?? [])
					.map((organization) => [organization.id, organization])
			: [],
	);
	return {
		status,
		// Two organizations can share a name; the short name tells them apart.
		options: [...names.values()]
			.map(({ id, name, slug }) => ({ value: id, label: `${name} (${slug})` }))
			.sort((a, b) => a.label.localeCompare(b.label)),
		retry: () => {
			for (const page of pages) if (page.isError) void page.refetch();
		},
	};
}

/** The resets the chosen organization can still use, and nothing else about it. */
function OrganizationAvailableResets({
	organizationId,
}: {
	organizationId: string;
}) {
	const resets = useQuery({
		...billingUsageResetsQueryOptions(organizationId),
		staleTime: 0,
	});
	if (resets.isPending) return <Text tone="secondary">Loading resets…</Text>;
	if (resets.isError)
		return (
			<LoadError
				title="This organization's resets could not be loaded"
				error={resets.error}
				onRetry={() => void resets.refetch()}
			/>
		);
	const { available } = resets.data;
	if (available.length === 0)
		return <Text tone="secondary">No resets available there now.</Text>;
	return (
		<div className="grid gap-1">
			<Text>Available there now ({available.length})</Text>
			<ul className="grid max-h-40 gap-1 overflow-y-auto">
				{available.map((reset) => (
					<li key={reset.id}>
						<Text tone="secondary">
							Expires {formatResetDate(reset.expiresAt, true)}
							{reset.reason ? ` · ${reset.reason}` : ""}
						</Text>
					</li>
				))}
			</ul>
		</div>
	);
}

/** Tedix platform admins: give any organization one reset with an expiry. */
function GrantUsageReset() {
	const [open, setOpen] = useState(false);
	const [pending, setPending] = useState(false);
	// One key per opened dialog: a second click or a retry repeats the same
	// grant, and only opening the dialog again can give another reset.
	const [grantKey, setGrantKey] = useState("");
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (pending) return;
				if (next) setGrantKey(crypto.randomUUID());
				setOpen(next);
			}}
		>
			<DialogTrigger render={<Button variant="outline" />}>
				Grant reset
			</DialogTrigger>
			<DialogContent>
				<GrantUsageResetForm
					key={grantKey}
					idempotencyKey={grantKey}
					onPendingChange={setPending}
					onClose={() => setOpen(false)}
				/>
			</DialogContent>
		</Dialog>
	);
}

function GrantUsageResetForm({
	idempotencyKey,
	onPendingChange,
	onClose,
}: {
	idempotencyKey: string;
	onPendingChange: (pending: boolean) => void;
	onClose: () => void;
}) {
	const [organizationId, setOrganizationId] = useState("");
	const [expires, setExpires] = useState(defaultExpiry);
	const [reason, setReason] = useState("");
	const expiresId = useId();
	const reasonId = useId();
	const minExpiry = todayUtc();
	// YYYY-MM-DD strings compare in date order.
	const expiryValid = expires !== "" && expires >= minExpiry;
	const organizations = useOrganizationOptions();
	const organization = organizations.options.find(
		(option) => option.value === organizationId,
	);
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: (target: { value: string; label: string }) =>
			osApi.billing.grantUsageReset({
				organizationId: target.value,
				// The reset lasts through the chosen day, UTC.
				expiresAt: `${expires}T23:59:59.000Z`,
				reason: reason.trim() || undefined,
				idempotencyKey,
			}),
		onMutate: () => onPendingChange(true),
		onSuccess: (_result, target) => {
			toast.success(`Reset given to ${target.label}`);
			onClose();
		},
		onSettled: () => {
			onPendingChange(false);
			// Also after an error: a lost reply can hide a grant that was saved.
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.billingUsageResets(),
			});
		},
	});
	const canGrant =
		organization !== undefined &&
		expiryValid &&
		!mutation.isPending &&
		!mutation.isSuccess;
	return (
		<form
			className="grid gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				if (canGrant) mutation.mutate(organization);
			}}
		>
			<DialogHeader>
				<DialogTitle>Grant a limit reset</DialogTitle>
				<DialogDescription>
					Gives the organization you choose one reset. Its owners and admins can
					use it until it expires to get this month's included credits back.
				</DialogDescription>
			</DialogHeader>
			<div className="grid justify-items-start gap-2">
				<Text weight="medium">Organization</Text>
				<OperationPicker
					label="Choose organization"
					options={organizations.options}
					status={organizations.status}
					onRetry={organizations.retry}
					value={organizationId}
					onSelect={(next) => {
						if (!mutation.isPending) setOrganizationId(next);
					}}
				/>
				{organizationId && (
					<OrganizationAvailableResets organizationId={organizationId} />
				)}
			</div>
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
				<Text tone="secondary">The organization's admins see this reason.</Text>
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
					onClick={onClose}
				>
					Cancel
				</Button>
				<Button type="submit" disabled={!canGrant} loading={mutation.isPending}>
					Grant reset
				</Button>
			</DialogFooter>
		</form>
	);
}
