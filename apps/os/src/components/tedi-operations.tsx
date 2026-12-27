import { useQuery } from "@tanstack/react-query";
import type { TediOperationsSummary } from "@tedix/api-contract/contracts/tedis";
import { LoadError } from "@/components/kumo/alert";
import { ListSkeleton } from "@/components/list-skeleton";
import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { plainToolTitle, stripRawUuids } from "@/lib/approval-titles";
import { humanize } from "@/lib/format";
import { tediOperationsSummaryQueryOptions } from "@/lib/query-options/tedis";
import { relativeTime } from "@/lib/time";

function when(iso: string | null | undefined) {
	return iso ? relativeTime(iso) : "";
}

function toolCallLabel(
	call: NonNullable<TediOperationsSummary["pulse"]["lastToolCall"]>,
) {
	const outcome =
		call.success === null ? "" : call.success ? " succeeded" : " failed";
	return `${call.toolName ? plainToolTitle(call.toolName) : "Unnamed tool"}${outcome}, ${when(call.createdAt)}`;
}

/** Saved text without ids; a bare key such as `reply_drafting` reads as words. */
function readable(value: string): string {
	const text = stripRawUuids(value);
	if (!text) return "Not described";
	return /\s/.test(text) ? text : plainToolTitle(text);
}

function Row({ label, value }: { label: string; value: string }) {
	return (
		<div className="grid min-w-0 gap-0.5 [overflow-wrap:anywhere]">
			<Text role="label" tone="secondary">
				{label}
			</Text>
			<Text role="body">{value}</Text>
		</div>
	);
}

function Summary({ summary }: { summary: TediOperationsSummary }) {
	const { pulse } = summary;
	const role = summary.delegationProfile.activeRole;
	const openObjectives = summary.objectives.filter(
		(objective) => objective.status !== "completed",
	).length;
	return (
		<div className="grid min-w-0 gap-4">
			<div className="grid min-w-0 gap-4 md:grid-cols-2">
				<Row
					label="Decisions in the last 24 hours"
					value={String(pulse.decisionsLast24h)}
				/>
				<Row
					label="Facts learned in the last 24 hours"
					value={String(pulse.factsLearnedLast24h)}
				/>
				<Row
					label="Last decision"
					value={
						pulse.lastRationale
							? `${readable(pulse.lastRationale.action)}, ${when(pulse.lastRationale.createdAt)}`
							: "None yet"
					}
				/>
				<Row
					label="Last fact learned"
					value={
						pulse.lastFactLearned
							? `${readable(pulse.lastFactLearned.summary ?? pulse.lastFactLearned.factType)}, ${when(pulse.lastFactLearned.createdAt)}`
							: "None yet"
					}
				/>
				<Row
					label="Last tool used"
					value={
						pulse.lastToolCall ? toolCallLabel(pulse.lastToolCall) : "None yet"
					}
				/>
				<Row
					label="Role"
					value={
						role
							? `${role.roleName}, ${humanize(role.careerStage)}`
							: "No role assigned"
					}
				/>
				<Row
					label="Goals"
					value={`${openObjectives} open, ${summary.completedObjectives} reached`}
				/>
			</div>
			{summary.crons.length > 0 && (
				<div className="grid min-w-0 gap-1">
					<Text role="label" tone="secondary">
						Scheduled jobs
					</Text>
					<ul className="grid gap-0.5">
						{summary.crons.map((cron) => (
							<li key={cron.name}>
								<Text role="label" className="break-words">
									{readable(cron.name)}:{" "}
									{cron.lastExecutedAt
										? `${cron.lastSuccess === null ? "running" : cron.lastSuccess ? "succeeded" : "failed"}, ${when(cron.lastExecutedAt)}`
										: "has not run"}
								</Text>
							</li>
						))}
					</ul>
				</div>
			)}
			{summary.approvalFatigueSignal && (
				<Text role="label" tone="secondary">
					People may be approving too quickly:{" "}
					{readable(summary.approvalFatigueSignal.type)}
					{summary.approvalFatigueSignal.evidence.length > 0 &&
						`. ${summary.approvalFatigueSignal.evidence.map(stripRawUuids).join(" ")}`}
				</Text>
			)}
		</div>
	);
}

export function TediOperations({ tediId }: { tediId: string }) {
	const query = useQuery(tediOperationsSummaryQueryOptions(tediId));
	const summary = query.data?.data[0];

	return (
		<section className="grid min-w-0 gap-3" aria-label="Recent activity">
			<SectionTitle>Recent activity</SectionTitle>
			{query.isPending && <ListSkeleton rows={3} rowClassName="h-10" />}
			{query.isError && (
				<LoadError
					title="Activity summary could not be loaded"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			)}
			{query.data && !summary && (
				<Text role="label" tone="secondary">
					No activity summary for this tedi right now.
				</Text>
			)}
			{summary && <Summary summary={summary} />}
		</section>
	);
}
