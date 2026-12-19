import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { HarnessPromotionStatus } from "@tedix/api-contract/schemas/harness-promotion";
import type { HarnessVersion } from "@tedix/api-contract/schemas/harness-version";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { formatCount, formatPercent } from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { harnessEvalSummaryQueryOptions } from "@/lib/query-options/harness";

/** Statuses the promotion ladder can move forward from. */
const ADVANCEABLE: ReadonlySet<HarnessPromotionStatus> = new Set([
	"proposed",
	"evaluated",
	"canary",
]);

/** Advancing a version requires an admin-tier role and a forward step. */
export function canAdvanceVersion(
	role: string | null | undefined,
	status: HarnessPromotionStatus,
) {
	return (role === "owner" || role === "admin") && ADVANCEABLE.has(status);
}

/** Plain-language result of one advance call. */
function describeAdvance(
	decision: {
		applied: boolean;
		nextStatus: HarnessPromotionStatus;
		reasons: string[];
	} | null,
): { ok: boolean; message: string } {
	if (decision === null) {
		return { ok: false, message: "This version no longer exists." };
	}
	if (decision.applied) {
		return {
			ok: true,
			message: `Moved to ${PROMOTION_STATUS[decision.nextStatus].label}.`,
		};
	}
	const reasons = decision.reasons.join(" ");
	return {
		ok: false,
		message: reasons
			? `Not advanced: ${reasons}`
			: "Not advanced: the promotion gate did not allow it.",
	};
}

export function AdvanceVersion({ version }: { version: HarnessVersion }) {
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const advance = useMutation({
		mutationFn: () =>
			osApi.harness.promoteHarnessVersion({ harnessVersionId: version.id }),
		onSettled: async () => {
			setConfirming(false);
			await queryClient.invalidateQueries({
				queryKey: osQuery.harness.key({ type: "query" }),
			});
		},
	});
	const result = advance.data ? describeAdvance(advance.data.decision) : null;
	return (
		<div data-slot="harness-advance" className="grid min-w-0 gap-1">
			{confirming ? (
				<div
					className="flex flex-wrap items-center gap-2"
					role="group"
					aria-label="Confirm advance"
				>
					<Text as="span" role="label" tone="secondary">
						Advance version {version.version} one step? It will not become the
						active version.
					</Text>
					<Button
						size="sm"
						loading={advance.isPending}
						onClick={() => advance.mutate()}
					>
						Advance
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={advance.isPending}
						onClick={() => setConfirming(false)}
					>
						Cancel
					</Button>
				</div>
			) : (
				<Button
					size="sm"
					variant="link"
					className="w-fit"
					onClick={() => {
						advance.reset();
						setConfirming(true);
					}}
				>
					Advance one step
				</Button>
			)}
			{result && (
				<Text
					as="span"
					role="label"
					tone={result.ok ? "secondary" : "error"}
					data-slot="harness-advance-result"
				>
					{result.message}
				</Text>
			)}
			{advance.isError && (
				<Text as="span" role="label" tone="error">
					{isAuthorizationError(advance.error)
						? "Your access does not allow advancing versions."
						: "The version could not be advanced. Try again."}
				</Text>
			)}
		</div>
	);
}

export const PROMOTION_STATUS: Record<
	HarnessPromotionStatus,
	{ label: string; variant: BadgeVariant }
> = {
	proposed: { label: "Proposed", variant: "outline" },
	evaluated: { label: "Evaluated", variant: "info" },
	canary: { label: "Canary", variant: "warning" },
	active: { label: "Active", variant: "success" },
	promoted: { label: "Promoted", variant: "success" },
	rejected: { label: "Rejected", variant: "secondary" },
	rolled_back: { label: "Rolled back", variant: "secondary" },
};

/** Evaluation evidence and blockers for advancing a version. */
export function HarnessPromotionGate({
	tediId,
	versionId,
}: {
	tediId: string;
	versionId: string;
}) {
	const evalSummary = useQuery({
		...harnessEvalSummaryQueryOptions(tediId, versionId),
		staleTime: 60_000,
	});
	return (
		<div data-slot="harness-gate" className="grid min-w-0 gap-1">
			<Text as="span" role="label" tone="secondary">
				Promotion gate
			</Text>
			{evalSummary.isPending && <ListSkeleton rows={1} />}
			{evalSummary.isError && (
				<LoadError
					title={
						isAuthorizationError(evalSummary.error)
							? "The promotion gate is not readable with your access"
							: "The promotion gate could not be loaded"
					}
					error={evalSummary.error}
					onRetry={() => {
						void evalSummary.refetch();
					}}
					retrying={evalSummary.isFetching}
				/>
			)}
			{evalSummary.isSuccess && (
				<div className="grid min-w-0 gap-0.5">
					<span className="flex min-w-0 flex-wrap items-center gap-1.5">
						<Badge
							variant={evalSummary.data.gate.eligible ? "success" : "warning"}
						>
							{evalSummary.data.gate.eligible ? "Eligible" : "Not eligible"}
						</Badge>
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="tabular-nums"
						>
							{formatCount(evalSummary.data.summary.passedCount)} passed ·{" "}
							{formatCount(evalSummary.data.summary.failedCount)} failed
							{evalSummary.data.summary.latestScore === null
								? ""
								: ` · latest score ${formatPercent(evalSummary.data.summary.latestScore)}`}
						</Text>
					</span>
					{evalSummary.data.gate.reasons.map((reason) => (
						<Text key={reason} as="span" role="label" tone="secondary">
							{reason}
						</Text>
					))}
				</div>
			)}
		</div>
	);
}
