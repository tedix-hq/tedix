import { Coins } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Meter } from "@/components/kumo/meter";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import type { CreditAllowance } from "@tedix/api-contract/schemas/billing-credits";
import {
	creditAllowancePercent,
	creditAllowanceRenewal,
	creditAllowanceSummary,
} from "@/components/credit-allowance-app";
import type { AllowanceUsage } from "@/lib/billing-credits";
import { settingsPagePath } from "@/lib/os-settings-pages";
import { myCreditsQueryOptions } from "@/lib/query-options/billing";
import {
	homeConversationChargesQueryOptions,
	workspaceConversationChargesQueryOptions,
} from "@/lib/query-options/home";
import { useCanReadBilling, useCreditShare } from "@/lib/use-credit-share";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** Below this share the ring stays hidden, so a sliver never reads as a spinner. */
const MIN_PERCENT = 10;

/** A finished turn's charges settle over the next minutes; read them again then. */
const SETTLE_READS_MS = [30_000, 120_000, 300_000, 900_000];

/** The usage words, exported for tests. */
function conversationUsageText(usage: AllowanceUsage): string {
	return `${usage.label} of this month's credits used in this conversation`;
}

/**
 * A small ring in the composer toolbar: what this conversation's settled runs
 * used, as a share of the organization's credits this month. The popover says
 * it in words; exact credit counts stay on Billing. It needs billing read
 * access for the monthly total, stays hidden until something has settled (or
 * below `MIN_PERCENT`), and never shows a guess while a read is pending or
 * failed. Without billing read access, the toolbar shows the member's own
 * credit usage or remaining allowance and when it renews or ends.
 */
export function ConversationUsageRing({
	conversationId,
	lastFinishedAt = null,
	settledRunCount,
	workspaceId,
}: {
	conversationId: string;
	workspaceId?: string;
	/** Runs that have finished; a change means new charges may have settled. */
	settledRunCount: number;
	/** When the newest run finished; its charges settle a little later. */
	lastFinishedAt?: string | null;
}) {
	const canReadBilling = useCanReadBilling();
	const context = useOsOperationalContext();
	const canReadMyCredits = context.data?.panelAccess?.myCredits === true;
	const homeCharges = useQuery({
		...homeConversationChargesQueryOptions(conversationId),
		enabled: canReadBilling && workspaceId === undefined,
		staleTime: 30_000,
	});
	const workspaceCharges = useQuery({
		...workspaceConversationChargesQueryOptions(
			workspaceId ?? "",
			conversationId,
		),
		enabled: canReadBilling && workspaceId !== undefined,
		staleTime: 30_000,
	});
	const myCredits = useQuery({
		...myCreditsQueryOptions(),
		enabled: canReadMyCredits,
		staleTime: 30_000,
		retry: false,
	});
	const charges = workspaceId === undefined ? homeCharges : workspaceCharges;
	const lastCount = useRef(settledRunCount);
	const { refetch } = charges;
	const { refetch: refetchMyCredits } = myCredits;
	useEffect(() => {
		if (lastCount.current === settledRunCount) return;
		lastCount.current = settledRunCount;
		if (canReadBilling) void refetch();
		if (canReadMyCredits) void refetchMyCredits();
	}, [
		canReadBilling,
		canReadMyCredits,
		settledRunCount,
		refetch,
		refetchMyCredits,
	]);
	const settling =
		canReadBilling && workspaceId !== undefined ? lastFinishedAt : null;
	useEffect(() => {
		if (!settling) return;
		const timers = SETTLE_READS_MS.map(
			(delay) => Date.parse(settling) + delay - Date.now(),
		)
			.filter((wait) => wait > 0)
			.map((wait) => setTimeout(() => void refetch(), wait));
		return () => timers.forEach(clearTimeout);
	}, [settling, refetch]);
	const allowance =
		canReadMyCredits && !myCredits.isError ? myCredits.data : null;
	const settled =
		!charges.isError && charges.data && charges.data.chargeCount > 0
			? charges.data.credits
			: null;
	const usage = useCreditShare(
		settled,
		workspaceId === undefined ? undefined : workspaceCharges.data?.periodStart,
	);

	if (!canReadBilling && !canReadMyCredits && context.isSuccess)
		return (
			<Text role="caption" tone="secondary">
				Credits unavailable for this account
			</Text>
		);
	if (!canReadBilling)
		return allowance ? <MemberAllowanceRing allowance={allowance} /> : null;
	if (!usage || usage.percent < MIN_PERCENT) return null;
	return (
		<PopoverRoot>
			<Tooltip>
				<TooltipTrigger
					render={
						<PopoverTrigger
							render={
								<Button
									aria-label={`Usage: ${conversationUsageText(usage)}`}
									className="chat-usage-ring"
									data-credit-percent={usage.percent}
									size="icon-sm"
									type="button"
									variant="ghost"
								/>
							}
						/>
					}
				>
					<UsageRing percent={usage.percent} />
				</TooltipTrigger>
				<TooltipContent>{conversationUsageText(usage)}</TooltipContent>
			</Tooltip>
			<PopoverContent side="top" align="end" className="w-56 p-3">
				<div className="flex items-baseline justify-between gap-3">
					<PopoverTitle className="font-medium type-tedix-body">
						This conversation
					</PopoverTitle>
					<Text as="span" role="label" className="tabular-nums">
						{usage.label}
					</Text>
				</div>
				<Meter
					aria-label="Share of this month's credits used in this conversation"
					label=""
					hideLabel
					value={visibleShare(usage.percent)}
					getAriaValueText={() => usage.label}
					className="mt-2 gap-0"
					trackClassName="h-1.5"
				/>
				<div className="mt-2 flex items-center justify-between gap-3">
					<Text as="span" role="label" tone="secondary">
						of this month's credits
					</Text>
					<Link href="/admin/billing">Billing</Link>
				</div>
				{allowance?.capCredits != null && (
					<div className="mt-3 border-t border-kumo-line pt-3">
						<MemberAllowanceDetails allowance={allowance} />
					</div>
				)}
			</PopoverContent>
		</PopoverRoot>
	);
}

/** The member's credit details, with a ring when a monthly cap applies. */
function MemberAllowanceRing({ allowance }: { allowance: CreditAllowance }) {
	const percent = creditAllowancePercent(allowance);
	const text = `${creditAllowanceSummary(allowance)}. ${creditAllowanceRenewal(allowance)}.`;
	return (
		<PopoverRoot>
			<Tooltip>
				<TooltipTrigger
					render={
						<PopoverTrigger
							render={
								<Button
									aria-label={`Your credits: ${text}`}
									className="chat-usage-ring"
									data-credit-percent={percent ?? undefined}
									size="icon-sm"
									type="button"
									variant="ghost"
								/>
							}
						/>
					}
				>
					{percent === null ? (
						<Coins aria-hidden size={16} />
					) : (
						<UsageRing percent={percent} />
					)}
				</TooltipTrigger>
				<TooltipContent>{text}</TooltipContent>
			</Tooltip>
			<PopoverContent side="top" align="end" className="w-64 p-3">
				<MemberAllowanceDetails allowance={allowance} />
			</PopoverContent>
		</PopoverRoot>
	);
}

function MemberAllowanceDetails({ allowance }: { allowance: CreditAllowance }) {
	const percent = creditAllowancePercent(allowance);
	const summary = creditAllowanceSummary(allowance);
	return (
		<>
			<PopoverTitle className="font-medium type-tedix-body">
				Your credits
			</PopoverTitle>
			<Text as="p" role="label" className="mt-1 tabular-nums">
				{summary}
			</Text>
			{percent !== null && (
				<Meter
					aria-label="Share of your monthly credits used"
					label=""
					hideLabel
					value={visibleShare(percent)}
					getAriaValueText={() => summary}
					className="mt-2 gap-0"
					trackClassName="h-1.5"
				/>
			)}
			<div className="mt-2 flex items-center justify-between gap-3">
				<Text as="span" role="label" tone="secondary">
					{creditAllowanceRenewal(allowance)}
				</Text>
				<Link href={settingsPagePath("workspace")}>Details</Link>
			</div>
		</>
	);
}

/** Any use shows at least a sliver, so "<1%" never looks empty. */
function visibleShare(percent: number): number {
	return percent > 0 ? Math.min(100, Math.max(percent, 4)) : 0;
}

/** A 16 px doughnut. */
function UsageRing({ percent }: { percent: number }) {
	const radius = 6;
	const circumference = 2 * Math.PI * radius;
	const shown = visibleShare(percent);
	return (
		<svg aria-hidden width={16} height={16} viewBox="0 0 16 16">
			<circle
				cx={8}
				cy={8}
				r={radius}
				fill="none"
				stroke="currentColor"
				strokeOpacity={0.25}
				strokeWidth={2.5}
			/>
			<circle
				cx={8}
				cy={8}
				r={radius}
				fill="none"
				stroke="currentColor"
				strokeWidth={2.5}
				strokeLinecap="round"
				strokeDasharray={`${(shown / 100) * circumference} ${circumference}`}
				transform="rotate(-90 8 8)"
			/>
		</svg>
	);
}
