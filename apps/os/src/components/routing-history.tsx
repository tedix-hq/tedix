import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { RoutingHistoryResult } from "@tedix/api-contract/schemas/routing-mode";
import { ROUTING_MODE_LABELS } from "@tedix/api-contract/utils/routing-mode";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { errorMessage } from "@/lib/orpc-error";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import {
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
import { LoadingArea } from "@/components/loading-area";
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
	const [open, setOpen] = useState(false);
	return (
		<details
			className="rounded-lg border border-kumo-line p-4"
			onToggle={(event) => setOpen(event.currentTarget.open)}
		>
			<summary className="type-tedix-section cursor-pointer">
				Routing history
			</summary>
			{open && (
				<div className="mt-4">
					<RoutingHistoryList workItemId={workItemId} />
				</div>
			)}
		</details>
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
					<Input label="Work Item ID" name="work" maxLength={128} />
					<KumoSelect<NonNullable<Decision["decider"]> | "all">
						label="Decider"
						value={decider}
						onValueChange={(value) => setDecider(value ?? "all")}
					>
						<KumoSelect.Option value="all">All deciders</KumoSelect.Option>
						<KumoSelect.Option value="Clef">Tedix</KumoSelect.Option>
						<KumoSelect.Option value="Jev">Second opinion</KumoSelect.Option>
					</KumoSelect>
					<KumoSelect<Decision["status"] | "all">
						label="Status"
						value={status}
						onValueChange={(value) => setStatus(value ?? "all")}
					>
						<KumoSelect.Option value="all">All statuses</KumoSelect.Option>
						<KumoSelect.Option value="ok">Selected</KumoSelect.Option>
						<KumoSelect.Option value="unavailable">
							Unavailable
						</KumoSelect.Option>
					</KumoSelect>
					<Input label="From" name="from" type="date" />
					<Input label="Through" name="through" type="date" />
					<Button type="submit" variant="outline">
						Apply filters
					</Button>
				</form>
			)}
			{history.isPending && (
				<LoadingArea className="h-24" label="Loading routing history" />
			)}
			{history.isError && (
				<Alert variant="destructive">
					<AlertTitle>Routing history could not be loaded</AlertTitle>
					<AlertDescription>
						{errorMessage(
							history.error,
							"Routing history could not be loaded. Check your connection and try again.",
						)}{" "}
						<Button variant="outline" onClick={() => void history.refetch()}>
							Retry
						</Button>
					</AlertDescription>
				</Alert>
			)}
			{!history.isPending && !history.isError && rows.length === 0 && (
				<Text as="p" tone="secondary">
					No routing decisions found.
				</Text>
			)}
			{rows.map((decision) => (
				<RoutingDecision
					key={decision.id}
					decision={decision}
					showWork={!workItemId}
				/>
			))}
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
	const route = [decision.executor, detail?.selectedModel, detail?.effort]
		.filter(Boolean)
		.join(" / ");
	return (
		<details className="rounded-lg border border-kumo-line p-3">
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
						Open Work Item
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
						Routed after Attempt {detail.afterAttemptId}
					</Text>
				)}
				{scoring && scoring.choices.length > 0 && (
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Route</TableHead>
								<TableHead>Measured success</TableHead>
								<TableHead>Results</TableHead>
								{decision.decider === "Jev" && (
									<TableHead>Confidence</TableHead>
								)}
								<TableHead>Expected cost</TableHead>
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
									<TableCell>
										{formatPercent(
											choice.successRate ?? choice.expectedSuccess ?? null,
										)}
									</TableCell>
									<TableCell>{formatNumber(choice.attempts)}</TableCell>
									{decision.decider === "Jev" && (
										<TableCell>
											{formatPercent(
												detail.probabilities?.[choice.key] ?? null,
											)}
										</TableCell>
									)}
									<TableCell>{formatUsd(choice.expectedCostUsd)}</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
				{decision.attempts.length > 0 ? (
					decision.attempts.map((attempt) => (
						<Text key={attempt.id} as="p">
							Attempt {attempt.attemptNumber} ·{" "}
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
