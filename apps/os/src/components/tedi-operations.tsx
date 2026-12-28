import { useQuery } from "@tanstack/react-query";
import type { TediOperationsSummary } from "@tedix/api-contract/contracts/tedis";
import { LoadError } from "@/components/kumo/alert";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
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
	const tool = call.toolName && stripRawUuids(call.toolName);
	return `${tool ? plainToolTitle(tool) : "Unnamed tool"}${outcome}, ${when(call.createdAt)}`;
}

/** Saved descriptions can contain run references and keys inside a sentence. */
function readable(value: string): string {
	const text = stripRawUuids(value.replace(/\brun:\/\/[a-z0-9-]+/gi, "a run"));
	if (!text) return "Not described";
	return /\s/.test(text)
		? text
				.replace(/\bbrain-reflection\b/g, "brain reflection")
				.replace(/\b[a-z0-9]+(?:_[a-z0-9]+)+\b/gi, humanize)
		: plainToolTitle(text);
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
	const { pulse, approvalFatigueSignal, crons } = summary;
	const decision = pulse.lastRationale?.action;
	const fact = pulse.lastFactLearned;
	const factDescription = fact && (fact.summary ?? fact.factType);
	const toolName = pulse.lastToolCall?.toolName;
	const savedDetails = [
		[
			"Last decision as saved",
			decision && readable(decision) !== decision ? decision : null,
		],
		[
			"Last fact as saved",
			factDescription && readable(factDescription) !== factDescription
				? factDescription
				: null,
		],
		["Source of the last fact", fact?.source],
		[
			"Tool name as saved",
			toolName && plainToolTitle(toolName) !== toolName ? toolName : null,
		],
		["Approval check", approvalFatigueSignal?.evidence.join(", ")],
	].filter((entry) => entry[1]);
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
			{crons.length > 0 && (
				<div className="grid min-w-0 gap-1">
					<Text role="label" tone="secondary">
						Scheduled jobs
					</Text>
					<ul className="grid gap-0.5">
						{crons.map((cron) => (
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
			{approvalFatigueSignal && (
				<Text role="label" tone="secondary">
					People may be approving too quickly.
				</Text>
			)}
			{(savedDetails.length > 0 || crons.length > 0) && (
				<Collapsible>
					<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<ul className="m-0 grid list-none gap-0.5 p-0 type-tedix-caption wrap-anywhere">
							{savedDetails.map(([label, value]) => (
								<li key={label}>
									{label}: <code>{value}</code>
								</li>
							))}
							{crons.map((cron) => (
								<li key={cron.name}>
									Job name as saved: <code>{cron.name}</code>
									{cron.lastRunId && (
										<>
											{" "}
											· Last run ID: <code>{cron.lastRunId}</code>
										</>
									)}
								</li>
							))}
						</ul>
					</CollapsibleDefaultContent>
				</Collapsible>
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
