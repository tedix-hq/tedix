import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { creditRenewalSentence } from "@tedix/api-contract/schemas/runtime-entitlements";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { outOfCreditsText, canManageCredits } from "@/lib/credit-stop-guidance";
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
	const permissions = context?.authority?.permissions;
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
	return (
		<span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
			<Text as="span">{outOfCreditsText(renewal, canManage, "task")}</Text>
			{outOfCreditsLinks({ canManage, trial }).map(({ label, href }) => (
				<Link key={href} href={href}>
					{label}
				</Link>
			))}
			{retryItemId && permissions?.includes("tedis:update") ? (
				<Button
					size="xs"
					variant="outline"
					disabled={retry.isPending || retry.isSuccess}
					onClick={() => retry.mutate(retryItemId)}
				>
					{retry.isSuccess ? "Task restarted" : "Try again"}
				</Button>
			) : null}
			{retry.isError ? (
				<Text as="span" tone="error">
					Couldn’t restart the task. Check your access and the latest run.
				</Text>
			) : null}
		</span>
	);
}
