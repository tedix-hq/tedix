import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { RoutingHistoryResult } from "@tedix/api-contract/schemas/routing-mode";
import { ROUTING_MODE_LABELS } from "@tedix/api-contract/utils/routing-mode";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import {
	Collection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { ListState } from "@/components/list-state";
import {
	formatNumber,
	formatPercent,
	formatUsd,
	sentenceCase,
} from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import {
	plainRoutingText,
	routingDeciderName,
} from "@/lib/routing-decider-names";
import { absoluteTime } from "@/lib/time";

type Decision = RoutingHistoryResult["data"][number];
type Cursor = NonNullable<RoutingHistoryResult["nextCursor"]> | undefined;

export function WorkRoutingHistory({ workItemId }: { workItemId: string }) {
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>Routing history</CollapsibleDefaultTrigger>
			<CollapsibleContent>
				<div className="pt-3">
					<RoutingHistoryList workItemId={workItemId} />
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

export function RoutingHistory() {
	return (
		<SettingsSection aria-label="Routing history">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Routing history</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				<RoutingHistoryList />
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function RoutingHistoryList({ workItemId }: { workItemId?: string }) {
	const [decider, setDecider] = useState<
		NonNullable<Decision["decider"]> | "all"
	>("all");
	const [status, setStatus] = useState<Decision["status"] | "all">("all");
	const [filters, setFilters] = useState<{
		workItemId?: string;
		decider?: NonNullable<Decision["decider"]>;
		status?: Decision["status"];
		since?: string;
		until?: string;
	}>({});
	const history = useInfiniteQuery(
		osQuery.routingMode.history.infiniteOptions({
			input: (cursor: Cursor) => ({
				...filters,
				workItemId: workItemId ?? filters.workItemId,
				collapse: !workItemId,
				cursor,
			}),
			initialPageParam: undefined as Cursor,
			getNextPageParam: (page) => page.nextCursor ?? undefined,
		}),
	);
	const rows = history.data?.pages.flatMap((page) => page.data) ?? [];
	return (
		<div className="grid gap-4">
			{!workItemId && (
				<form
					className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-3"
					onSubmit={(event) => {
						event.preventDefault();
						const form = new FormData(event.currentTarget);
						const from = String(form.get("from") ?? "");
						const through = String(form.get("through") ?? "");
						const last = through ? new Date(`${through}T00:00:00`) : null;
						if (last) last.setDate(last.getDate() + 1);
						setFilters({
							workItemId: String(form.get("work") ?? "").trim() || undefined,
							decider: decider === "all" ? undefined : decider,
							status: status === "all" ? undefined : status,
							since: from
								? new Date(`${from}T00:00:00`).toISOString()
								: undefined,
							until: last?.toISOString(),
						});
					}}
				>
					<Input label="Task ID" name="work" maxLength={128} />
					<KumoSelect<NonNullable<Decision["decider"]> | "all">
						label="Decider"
						value={decider}
						items={[
							{ value: "all", label: "All deciders" },
							{ value: "Clef", label: "Tedix" },
							{ value: "Jev", label: "Second opinion" },
						]}
						onValueChange={(value) => setDecider(value ?? "all")}
					/>
					<KumoSelect<Decision["status"] | "all">
						label="Status"
						value={status}
						items={[
							{ value: "all", label: "All statuses" },
							{ value: "ok", label: "Selected" },
							{ value: "unavailable", label: "Unavailable" },
						]}
						onValueChange={(value) => setStatus(value ?? "all")}
					/>
					<Input label="From" name="from" type="date" />
					<Input label="Through" name="through" type="date" />
					<Button type="submit" variant="outline">
						Apply filters
					</Button>
				</form>
			)}
			<ListState
				query={{
					data: history.data,
					error: history.error,
					isError: history.isError,
					isFetching: history.isFetching,
					isPending: history.isPending,
					refetch: history.isFetchNextPageError
						? history.fetchNextPage
						: history.refetch,
				}}
				label="routing history"
				isEmpty={rows.length === 0}
				empty={
					<Text as="p" tone="secondary">
						No routing decisions found.
					</Text>
				}
			>
				<Collection aria-label="Routing decisions">
					{rows.map((decision) => (
						<li key={decision.id}>
							<RoutingDecision decision={decision} showWork={!workItemId} />
						</li>
					))}
				</Collection>
			</ListState>
			{history.hasNextPage && (
				<div>
					<Button
						variant="outline"
						disabled={history.isFetching}
						onClick={() => void history.fetchNextPage()}
					>
						Load older decisions
					</Button>
				</div>
			)}
		</div>
	);
}

function RoutingDecision({
	decision,
	showWork,
}: {
	decision: Decision;
	showWork: boolean;
}) {
	const { detail } = decision;
	const scoring = detail?.scoring;
	// Present only for a reader with billing access.
	const showsAllowance = scoring?.choices.some(
		(choice) => choice.allowance?.summary,
	);
	const route = [decision.executor, detail?.selectedModel, detail?.effort]
		.filter(Boolean)
		.join(" / ");
	return (
		<details className="p-3">
			<summary className="type-tedix-control cursor-pointer">
				{showWork && decision.workTitle && `${decision.workTitle} · `}
				{decision.decider
					? routingDeciderName(decision.decider)
					: decision.model}{" "}
				· {route || "Unavailable"} · {absoluteTime(decision.at)}
				{decision.repeatCount > 1 &&
					` · ${decision.repeatCount} identical decisions`}
			</summary>
			<div className="mt-3 grid gap-2">
				{showWork && decision.workItemId && (
					<Link
						className="type-tedix-control text-kumo-link underline"
						to="/work/items/$workItemId"
						params={{ workItemId: decision.workItemId }}
					>
						Open task
					</Link>
				)}
				<Text as="p" tone="secondary">
					{ROUTING_MODE_LABELS[decision.mode]} ·{" "}
					{decision.status === "ok" ? "Selected" : "Unavailable"}
					{detail?.shadow && " · Shadow comparison"}
					{detail?.stepUp && " · Step-up"}
					{decision.workVersion !== null &&
						` · Work revision ${decision.workVersion}`}
				</Text>
				{decision.reason && (
					<Text as="p">{plainRoutingText(decision.reason)}</Text>
				)}
				{detail?.jev && (
					<Text as="p">
						{detail.jev.called
							? "Second opinion was asked"
							: "Second opinion was not asked"}{" "}
						· Shortlist for second opinion:{" "}
						{detail.jev.shortlist.length
							? detail.jev.shortlist
									.map(({ executor, model, effort }) =>
										[executor, model, effort].filter(Boolean).join(" / "),
									)
									.join(", ")
							: "none"}
					</Text>
				)}
				<Text as="p">
					{decision.decider === "Jev" ? "Runner menu " : "Offered "}
					{detail
						? detail.menu
								.map(({ executor, routes }) =>
									routes.length
										? routes
												.map(({ model, effort }) =>
													[executor, model, effort].filter(Boolean).join(" / "),
												)
												.join(", ")
										: executor,
								)
								.join(", ")
						: decision.offered.join(", ")}
				</Text>
				{scoring?.bar !== undefined && (
					<Text as="p" tone="secondary">
						Earlier rule: success bar {formatPercent(scoring.bar)}
						{scoring.escalatedFrom &&
							` · Step-up from ${scoring.escalatedFrom}`}
					</Text>
				)}
				{detail?.afterAttemptId && (
					<Text as="p" tone="secondary">
						Assigned after run {detail.afterAttemptId}
					</Text>
				)}
				{scoring && scoring.choices.length > 0 && (
					<Table className="tabular-nums">
						<TableHeader>
							<TableRow>
								<TableHead>Route</TableHead>
								<TableHead className="text-right">Measured success</TableHead>
								<TableHead className="text-right">Results</TableHead>
								{decision.decider === "Jev" && (
									<TableHead className="text-right">Confidence</TableHead>
								)}
								<TableHead className="text-right">Expected cost</TableHead>
								{showsAllowance && <TableHead>Plan allowance</TableHead>}
							</TableRow>
						</TableHeader>
						<TableBody>
							{scoring.choices.map((choice) => (
								<TableRow key={choice.key}>
									<TableCell>
										{(choice.route
											? [
													choice.route.harness,
													choice.route.provider &&
														`via ${choice.route.provider}`,
													choice.route.model,
													choice.effort,
												]
											: [choice.tool, choice.model, choice.effort]
										)
											.filter(Boolean)
											.join(" / ")}
										{choice.key === detail?.chosenKey && " · Selected"}
										{choice.eligible === false && " · Ineligible"}
									</TableCell>
									<TableCell className="text-right">
										{formatPercent(
											choice.successRate ?? choice.expectedSuccess ?? null,
										)}
									</TableCell>
									<TableCell className="text-right">
										{formatNumber(choice.attempts)}
									</TableCell>
									{decision.decider === "Jev" && (
										<TableCell className="text-right">
											{formatPercent(
												detail.probabilities?.[choice.key] ?? null,
											)}
										</TableCell>
									)}
									<TableCell className="text-right">
										{formatUsd(choice.expectedCostUsd)}
									</TableCell>
									{showsAllowance && (
										<TableCell>{choice.allowance?.summary ?? "—"}</TableCell>
									)}
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
				{decision.attempts.length > 0 ? (
					decision.attempts.map((attempt) => (
						<Text key={attempt.id} as="p">
							Run {attempt.attemptNumber} ·{" "}
							{sentenceCase(attempt.outcome ?? attempt.runtimeState)}
						</Text>
					))
				) : (
					<Text as="p" tone="secondary">
						No run recorded yet.
					</Text>
				)}
			</div>
		</details>
	);
}
