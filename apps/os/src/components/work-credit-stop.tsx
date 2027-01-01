import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	monthlyCreditCapPath,
	readCreditStop,
	taskCreditStopGuidance,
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
import { homeChildRunActivityQueryOptions } from "@/lib/query-options/home";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { asRecord } from "@tedix/api-contract/utils/is-record";

/** Read the refused run's own credit evidence through existing chat access. */
export function WorkCreditStop({
	retryItemId,
	restartWait,
	code = "monthly_credit_limit_reached",
	tediId,
	childRunId,
}: {
	retryItemId?: string;
	restartWait?: string;
	code?: RuntimeEntitlementDenialCode;
	tediId?: string | null;
	childRunId?: unknown;
}) {
	const { data: context } = useOsOperationalContext();
	const canManage = canManageCredits(context?.authority);
	const setAside = code === "credits_set_aside";
	const needsPermission =
		setAside &&
		retryItemId &&
		context?.authority &&
		!context.authority.permissions?.includes("tedis:update");
	const cap = monthlyCreditCapPath(code);
	const childId = typeof childRunId === "string" ? childRunId : "";
	const evidence = useQuery({
		...homeChildRunActivityQueryOptions(tediId ?? "", childId),
		enabled: Boolean(!setAside && canManage && tediId && childId),
		retry: false,
	}).data?.evidence;
	const overview = useQuery({
		...billingOverviewQueryOptions(),
		enabled: !setAside && canManage && !cap,
	});
	const allowance = useQuery({
		...myCreditsQueryOptions(),
		enabled:
			!setAside &&
			!cap &&
			!canManage &&
			context?.panelAccess?.myCredits === true,
	});
	const status = canManage
		? overview.data?.account?.status
		: allowance.data?.accountStatus;
	const trial = status === undefined ? undefined : status === "trial";
	const terminal = asRecord(
		evidence?.events?.find((event) => event.kind === "run.failed")?.payload,
	);
	const refusal =
		readCreditStop(
			typeof terminal?.error === "string" ? terminal.error : null,
		) ??
		readCreditStop(
			typeof terminal?.message === "string" ? terminal.message : null,
		) ??
		readCreditStop(evidence?.preview);
	const detail =
		(refusal?.code === code ? refusal.detail : "") ||
		(trial ? "Trial credits do not renew." : "");
	const capQuote =
		canManage && /^This needs at least [\d,]+ credits?\./.exec(detail)?.[0];
	const links = setAside
		? []
		: cap
			? [
					canManage
						? { label: "Open monthly credit caps", href: cap }
						: {
								label: "See who can help",
								href: "/team?tab=members&role=owner",
							},
				]
			: outOfCreditsLinks({ canManage, trial, forTask: true });
	return (
		<span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
			<Text as="span" className="wrap-anywhere">
				{setAside
					? taskCreditStopGuidance(code)
					: cap
						? [capQuote, taskCreditStopGuidance(code)].filter(Boolean).join(" ")
						: outOfCreditsText(detail, canManage, "task")}
			</Text>
			{restartWait || needsPermission ? (
				<Text as="span" tone="secondary" className="basis-full wrap-anywhere">
					{restartWait ??
						"Ask an organization owner or admin to start this task again when credits are available."}
				</Text>
			) : null}
			{links.map(({ label, href }) => (
				<Link key={href} href={href}>
					{label}
				</Link>
			))}
			{retryItemId && !needsPermission && (
				<WorkDispatchRetry
					retryItemId={retryItemId}
					retryLabel={setAside ? "Start again" : "Try again"}
				/>
			)}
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
