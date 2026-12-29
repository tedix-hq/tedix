import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	creditRenewalSentence,
	type RuntimeEntitlementDenialCode,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import {
	canManageCredits,
	outOfCreditsText,
	planStopGuidance,
} from "@/lib/credit-stop-guidance";
import { osQuery } from "@/lib/os-query-options";
import { outOfCreditsLinks } from "@/lib/out-of-credits-links";
import {
	billingOverviewQueryOptions,
	myCreditsQueryOptions,
} from "@/lib/query-options/billing";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** Old run summaries can quote a different plan, private figures and raw addresses. */
export function WorkCreditStop({ retryItemId }: { retryItemId?: string }) {
	const { data: context } = useOsOperationalContext();
	const canManage = canManageCredits(context?.authority);
	const overview = useQuery({
		...billingOverviewQueryOptions(),
		enabled: canManage,
	});
	const allowance = useQuery({
		...myCreditsQueryOptions(),
		enabled: !canManage && context?.panelAccess?.myCredits === true,
	});
	const account = canManage ? overview.data?.account : undefined;
	const status = canManage ? account?.status : allowance.data?.accountStatus;
	const trial = status === undefined ? undefined : status === "trial";
	const renewal =
		trial || (account && status === "active")
			? creditRenewalSentence(account?.periodEnd ?? allowance.data?.periodEnd, {
					status,
					includedCredits: canManage
						? overview.data?.credits.includedCredits
						: undefined,
				})
			: "";
	return (
		<span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
			<Text as="span">{outOfCreditsText(renewal, canManage, "task")}</Text>
			{outOfCreditsLinks({ canManage, trial, forTask: true }).map(
				({ label, href }) => (
					<Link key={href} href={href}>
						{label}
					</Link>
				),
			)}
			{retryItemId && <WorkDispatchRetry retryItemId={retryItemId} />}
		</span>
	);
}

/** A tedi could not work because the organization has no running plan. */
export function WorkPlanStop({
	code,
	retryItemId,
}: {
	code: RuntimeEntitlementDenialCode;
	retryItemId?: string;
}) {
	const { data: context } = useOsOperationalContext();
	const { text, link } = planStopGuidance(
		code,
		canManageCredits(context?.authority),
	);
	return (
		<span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
			<Text as="span">{text}</Text>
			<Link href={link.href}>{link.label}</Link>
			{retryItemId && <WorkDispatchRetry retryItemId={retryItemId} />}
		</span>
	);
}

export function WorkDispatchRetry({
	retryItemId,
	dispatchFailed = false,
	retryLabel = "Try again",
}: {
	retryItemId?: string;
	dispatchFailed?: boolean;
	retryLabel?: string;
}) {
	const { data: context } = useOsOperationalContext();
	const client = useQueryClient();
	const retry = useMutation({
		mutationFn: (workItemId: string) =>
			osApi.kernelRuntime.retryDelegation({ workItemId }),
		onSettled: () =>
			Promise.all([
				client.invalidateQueries({ queryKey: osQuery.workItems.key() }),
				client.invalidateQueries({ queryKey: osQuery.workMap.key() }),
			]),
	});
	const run = retry.data?.run;
	// Admission also has a queued run and predicted child ID. Only the
	// dispatch acknowledgement records run.started for the returned child.
	const restarted =
		(run?.status === "queued" || run?.status === "running") &&
		run.metadata?.childRunLatestEventKind === "run.started" &&
		run.childRunId === retry.data?.childRunId;
	return (
		<span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
			{retryItemId &&
			context?.authority?.permissions?.includes("tedis:update") ? (
				<Button
					size="xs"
					variant="outline"
					disabled={retry.isPending || restarted}
					onClick={() => retry.mutate(retryItemId)}
				>
					{restarted ? "Task restarted" : retryLabel}
				</Button>
			) : null}
			{!restarted && (retry.isError || retry.isSuccess || dispatchFailed) ? (
				<Text as="span" tone="error">
					Restart not confirmed. Check the latest run before trying again.
				</Text>
			) : null}
		</span>
	);
}
