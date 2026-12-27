import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PromotionDecisionSchema } from "@tedix/api-contract/schemas/earned-delegation";
import type { z } from "zod";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { CopyableId } from "@/components/kumo/page-shell";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import {
	formatCount,
	humanize,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	earnedDelegationActivitiesQueryOptions,
	earnedDelegationDecisionsQueryOptions,
} from "@/lib/query-options/tedis";
import { absoluteTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { ENTRUSTMENT_LEVEL_LABELS } from "./tedi-entrustment";

type Decision = z.infer<typeof PromotionDecisionSchema>;

/** One pending proposal; approvers get Approve / Reject buttons. */
function DecisionRow({
	decision,
	canDecide,
	pending,
	onDecide,
}: {
	decision: Decision;
	canDecide: boolean;
	pending: boolean;
	onDecide: (approved: boolean) => void;
}) {
	useOsFormattingPreferences();
	return (
		<Surface className="grid min-w-0 gap-1 px-3 py-2.5" render={<li />}>
			<span className="flex flex-wrap items-center gap-1.5">
				<Badge variant="warning">{sentenceCase(decision.status)}</Badge>
				<Badge variant="outline">{sentenceCase(decision.kind)}</Badge>
			</span>
			<Text as="span" role="label" tone="secondary">
				{decision.toEntrustmentLevel
					? `${ENTRUSTMENT_LEVEL_LABELS[decision.toEntrustmentLevel]} · `
					: ""}
				{"Answer by "}
				<time dateTime={decision.proposalExpiresAt}>
					{absoluteTime(decision.proposalExpiresAt)}
				</time>
				{" · "}
				{formatCount(decision.evidenceRefs.length)} supporting{" "}
				{decision.evidenceRefs.length === 1 ? "record" : "records"}
			</Text>
			<Collapsible>
				<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<Text as="p" role="label" tone="secondary" className="m-0">
						Suggested by account
					</Text>
					<CopyableId value={decision.proposedById} label="account ID" />
				</CollapsibleDefaultContent>
			</Collapsible>
			{canDecide && (
				<span className="flex gap-2">
					<Button
						size="sm"
						variant="default"
						disabled={pending}
						onClick={() => onDecide(true)}
					>
						Approve
					</Button>
					<Button
						size="sm"
						variant="secondary"
						disabled={pending}
						onClick={() => onDecide(false)}
					>
						Reject
					</Button>
				</span>
			)}
		</Surface>
	);
}

/**
 * Pending delegation decisions for a tedi and the activities that can be
 * entrusted. Only an owner or settings administrator sees the decide buttons;
 * the server rechecks evidence, expiry and scope before applying anything.
 */
export function DelegationDecisions({ tediId }: { tediId: string }) {
	const queryClient = useQueryClient();
	const context = useOsOperationalContext();
	const authority = context.data?.authority;
	const canDecide =
		authority?.role === "owner" ||
		authority?.permissions.includes("settings:manage") === true;
	const decisions = useQuery(earnedDelegationDecisionsQueryOptions(tediId));
	const activities = useQuery(earnedDelegationActivitiesQueryOptions());
	const decide = useMutation({
		mutationFn: (input: { decisionId: string; approved: boolean }) =>
			osApi.earnedDelegation.decideDecision(input),
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.earnedDelegation(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.auditByResource(),
				}),
			]),
	});
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Decisions waiting for an answer</SectionTitle>
					<SectionDescription>
						Suggestions to let this tedi do more without asking first.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{decisions.isPending ? (
				<ListSkeleton rows={2} />
			) : decisions.isError ? (
				<LoadError
					title="The decisions could not be loaded"
					error={decisions.error}
					onRetry={() => void decisions.refetch()}
					retrying={decisions.isFetching}
				/>
			) : decisions.data.decisions.length === 0 ? (
				<Text as="span" role="label" tone="secondary">
					No decisions are waiting.
				</Text>
			) : (
				<ul className="m-0 grid list-none gap-1.5 p-0">
					{decisions.data.decisions.map((decision) => (
						<DecisionRow
							key={decision.id}
							decision={decision}
							canDecide={canDecide}
							pending={decide.isPending}
							onDecide={(approved) =>
								decide.mutate({ decisionId: decision.id, approved })
							}
						/>
					))}
				</ul>
			)}
			{decide.isError ? (
				<Text as="span" role="label" tone="error">
					The decision was not saved: {errorMessage(decide.error)}
				</Text>
			) : null}
			<Text as="span" role="label" tone="secondary">
				Activities this tedi could earn permission for
			</Text>
			{activities.isPending ? (
				<ListSkeleton rows={1} />
			) : activities.isError ? (
				<LoadError
					title="The activities could not be loaded"
					error={activities.error}
					onRetry={() => void activities.refetch()}
					retrying={activities.isFetching}
				/>
			) : activities.data.activities.length === 0 ? (
				<Text as="span" role="label" tone="secondary">
					No activities are defined yet.
				</Text>
			) : (
				<ul className="m-0 grid list-none gap-1 p-0">
					{activities.data.activities.map((activity) => (
						<Text as="li" role="label" tone="secondary" key={activity.id}>
							<span className="text-kumo-default">{activity.name}</span>
							{" · "}
							{activity.taskFamily} · {humanize(activity.riskLevel)} risk
						</Text>
					))}
				</ul>
			)}
		</PageSection>
	);
}
