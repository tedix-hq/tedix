import {
	formatNumber,
	formatPercent,
	formatUsd,
	useOsFormattingPreferences,
} from "@/lib/format";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type {
	GetRoutingModeResult,
	RoutingMode,
	SetRoutingModeInput,
} from "@tedix/api-contract/schemas/routing-mode";
import {
	ROUTING_MODE_DESCRIPTIONS,
	ROUTING_MODE_LABELS,
} from "@tedix/api-contract/utils/routing-mode";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { Input } from "@/components/kumo/input";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { LoadingArea } from "@/components/loading-area";
import { RunnerPolicyPanel } from "@/components/runner-policy-panel";
import { RunnersNowBlock } from "@/components/runners-now-block";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, formatDurationMs } from "@/lib/time";

const MODES = (["adaptive", "quality", "economy"] as const).map((value) => ({
	value,
	label: ROUTING_MODE_LABELS[value],
}));
const SOURCES: Record<string, string> = {
	default: "default",
	organization: "organization",
	project: "project pin",
	work_item: "Work Item pin",
};
const AGENTS: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	cursor: "Cursor",
	opencode: "OpenCode",
	devin: "Devin",
	"thread-host": "Thread host",
	tedi: "Tedi",
};
const COST_TRENDS: Record<string, string> = {
	lower: "cheaper than the 30-day average",
	higher: "dearer than the 30-day average",
	steady: "steady",
	unknown: "not enough data",
};
const SUCCESS_TRENDS: Record<string, string> = {
	higher: "above the 30-day average",
	lower: "below the 30-day average",
	steady: "steady",
	unknown: "not enough data",
};

/**
 * Routing mode for the organization: how Clef and the nightly retune trade
 * quality against cost, project and Work Item pins, Clef's recent picks with
 * their reasons, and cost per success with its trend. Owners edit; other
 * members read.
 */
export function RoutingModeApp() {
	useOsFormattingPreferences();
	const cache = useQueryClient();
	const state = useQuery(osQuery.routingMode.get.queryOptions({ input: {} }));
	const change = useMutation({
		mutationFn: (input: SetRoutingModeInput) => osApi.routingMode.set(input),
		onSuccess: (data) =>
			cache.setQueryData(osQuery.routingMode.get.queryKey({ input: {} }), data),
	});
	const data = state.data;
	return (
		<div className="grid gap-6">
			<RunnersNowBlock />
			<RunnerPolicyPanel canEdit={data?.canEdit ?? false} />
			{state.isPending ? (
				<LoadingArea className="h-40" label="Loading routing mode" />
			) : state.isError ? (
				<Alert variant="destructive">
					<AlertTitle>Routing mode could not be loaded</AlertTitle>
					<AlertDescription>
						{state.error.message}{" "}
						<Button variant="outline" onClick={() => void state.refetch()}>
							Retry
						</Button>
					</AlertDescription>
				</Alert>
			) : (
				<>
					{change.error && (
						<Alert variant="destructive">
							<AlertTitle>Routing mode was not changed</AlertTitle>
							<AlertDescription>{change.error.message}</AlertDescription>
						</Alert>
					)}
					<ModeSection
						data={state.data}
						busy={change.isPending}
						onChange={(input) => change.mutate(input)}
					/>
					<PinsSection
						data={state.data}
						busy={change.isPending}
						onChange={(input) => change.mutate(input)}
					/>
					<OutcomesSection outcomes={state.data.outcomes} />
					<KindOutcomesSection rows={state.data.outcomes.byKind} />
					<PicksSection picks={state.data.recentPicks} />
				</>
			)}
		</div>
	);
}

function ModeSection({
	data,
	busy,
	onChange,
}: {
	data: GetRoutingModeResult;
	busy: boolean;
	onChange: (input: SetRoutingModeInput) => void;
}) {
	const { mode, economySuccessFloor } = data.organization;
	const [floor, setFloor] = useState(
		String(Math.round(economySuccessFloor * 100)),
	);
	const floorValue = Number(floor) / 100;
	const floorValid =
		Number.isFinite(floorValue) && floorValue >= 0.5 && floorValue <= 0.99;
	return (
		<SettingsSection aria-label="Routing mode">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Routing mode</SectionTitle>
					<SectionDescription>
						How Clef picks an agent for each task, and how the nightly retune
						adjusts routing. Pins on a project or Work Item override it.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-3">
				{data.canEdit ? (
					<SegmentedControl<RoutingMode>
						ariaLabel="Organization routing mode"
						options={MODES}
						value={mode}
						onValueChange={(next) =>
							!busy && onChange({ scope: "organization", mode: next })
						}
					/>
				) : (
					<Text as="p">
						<strong>{ROUTING_MODE_LABELS[mode]}</strong>. Only an organization
						owner can change it.
					</Text>
				)}
				<Text as="p">{ROUTING_MODE_DESCRIPTIONS[mode]}</Text>
				{mode === "economy" &&
					(data.canEdit ? (
						<SettingsForm
							className="flex flex-wrap items-end gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (floorValid && !busy)
									onChange({
										scope: "organization",
										mode,
										economySuccessFloor: floorValue,
									});
							}}
						>
							<label className="flex flex-col gap-1">
								<Text role="label" weight="medium">
									Lowest success rate (%)
								</Text>
								<Input
									size="sm"
									type="number"
									min={50}
									max={99}
									value={floor}
									onChange={(event) => setFloor(event.target.value)}
									aria-invalid={!floorValid}
								/>
							</label>
							<Button type="submit" size="sm" disabled={!floorValid || busy}>
								Save floor
							</Button>
						</SettingsForm>
					) : (
						<Text as="p">
							Lowest success rate: {formatPercent(economySuccessFloor)}.
						</Text>
					))}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function PinsSection({
	data,
	busy,
	onChange,
}: {
	data: GetRoutingModeResult;
	busy: boolean;
	onChange: (input: SetRoutingModeInput) => void;
}) {
	const [scope, setScope] = useState<"project" | "work_item">("project");
	const [scopeId, setScopeId] = useState("");
	const [mode, setMode] = useState<RoutingMode>("quality");
	return (
		<SettingsSection aria-label="Routing mode pins">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Pins</SectionTitle>
					<SectionDescription>
						A Work Item pin wins over its project's pin, which wins over the
						organization's mode.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-3">
				{data.pins.length === 0 ? (
					<Text as="p" tone="secondary">
						No project or Work Item is pinned.
					</Text>
				) : (
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Pinned on</TableHead>
								<TableHead>Mode</TableHead>
								<TableHead>Changed</TableHead>
								{data.canEdit && (
									<TableHead>
										<span className="sr-only">Actions</span>
									</TableHead>
								)}
							</TableRow>
						</TableHeader>
						<TableBody>
							{data.pins.map((pin) => (
								<TableRow key={`${pin.scope}:${pin.scopeId}`}>
									<TableCell>
										{pin.scope === "project" ? "Project" : "Work Item"}{" "}
										<strong>{pin.label ?? pin.scopeId}</strong>
									</TableCell>
									<TableCell>{ROUTING_MODE_LABELS[pin.mode]}</TableCell>
									<TableCell>{absoluteTime(pin.updatedAt)}</TableCell>
									{data.canEdit && (
										<TableCell className="text-end">
											<Button
												size="sm"
												variant="outline"
												disabled={busy}
												onClick={() =>
													onChange({
														scope: pin.scope,
														scopeId: pin.scopeId,
														mode: null,
													})
												}
											>
												Remove
											</Button>
										</TableCell>
									)}
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
				{data.canEdit && (
					<SettingsForm
						aria-label="Add a pin"
						className="flex flex-wrap items-center gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							const id = scopeId.trim();
							if (!id || busy) return;
							onChange({ scope, scopeId: id, mode });
							setScopeId("");
						}}
					>
						<SegmentedControl<"project" | "work_item">
							ariaLabel="Pin on"
							compact
							options={[
								{ value: "project", label: "Project" },
								{ value: "work_item", label: "Work Item" },
							]}
							value={scope}
							onValueChange={setScope}
						/>
						<Input
							aria-label={scope === "project" ? "Project ID" : "Work Item ID"}
							className="min-w-48 flex-1"
							size="sm"
							value={scopeId}
							onChange={(event) => setScopeId(event.target.value)}
							placeholder={
								scope === "project"
									? "Paste the project ID"
									: "Paste the Work Item ID"
							}
						/>
						<SegmentedControl<RoutingMode>
							ariaLabel="Pinned mode"
							compact
							options={MODES}
							value={mode}
							onValueChange={setMode}
						/>
						<Button type="submit" size="sm" disabled={!scopeId.trim() || busy}>
							Pin
						</Button>
					</SettingsForm>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function OutcomesSection({
	outcomes,
}: {
	outcomes: GetRoutingModeResult["outcomes"];
}) {
	const week = outcomes.windows.find((window) => window.days === 7);
	const month = outcomes.windows.find((window) => window.days === 30);
	return (
		<SettingsSection aria-label="Cost per success">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Cost per success</SectionTitle>
					<SectionDescription>
						From recorded Work Attempts. Cost counts only Attempts that reported
						usage; a landed task is not proof its result is correct.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-3">
				<MetricGrid columns={4} appearance="bounded">
					<MetricItem
						label="Cost per success, 7 days"
						value={formatUsd(week?.costPerSuccessUsd ?? null)}
						description={`Trend: ${COST_TRENDS[outcomes.trend.costPerSuccess]}`}
					/>
					<MetricItem
						label="Cost per success, 30 days"
						value={formatUsd(month?.costPerSuccessUsd ?? null)}
					/>
					<MetricItem
						label="Success rate, 7 days"
						value={formatPercent(week?.successRate ?? null)}
						description={`Trend: ${SUCCESS_TRENDS[outcomes.trend.successRate]}`}
					/>
					<MetricItem
						label="Success rate, 30 days"
						value={formatPercent(month?.successRate ?? null)}
						description={`${month?.succeeded ?? 0} of ${month?.attempts ?? 0} Attempts`}
					/>
				</MetricGrid>
				{outcomes.agents.length > 0 && (
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Agent and model, 30 days</TableHead>
								<TableHead>Attempts</TableHead>
								<TableHead>Success</TableHead>
								<TableHead>Cost per success</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{outcomes.agents.map((agent) => (
								<TableRow key={`${agent.executor}:${agent.model ?? ""}`}>
									<TableCell>
										{AGENTS[agent.executor] ?? agent.executor}
										{agent.model ? ` · ${agent.model}` : ""}
									</TableCell>
									<TableCell>{agent.attempts}</TableCell>
									<TableCell>{formatPercent(agent.successRate)}</TableCell>
									<TableCell>{formatUsd(agent.costPerSuccessUsd)}</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

const weekCompare = (
	current: string,
	previous: string,
	previousAttempts: number,
) => (previousAttempts ? `${current} (was ${previous})` : current);

function KindOutcomesSection({
	rows,
}: {
	rows: GetRoutingModeResult["outcomes"]["byKind"];
}) {
	return (
		<SettingsSection aria-label="Results by kind of Work">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Results by kind of Work</SectionTitle>
					<SectionDescription>
						The last 7 days for each kind of Work and agent, model and effort,
						with the 7 days before in brackets. Verified success counts Attempts
						that succeeded and were not redone later. Rounds is the average try
						number of a success. Asked a person is the share of tasks that
						stopped to wait on someone. Few Attempts are not proof of strength
						or weakness.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				{rows.length === 0 ? (
					<Text as="p" tone="secondary">
						No Work Attempts finished in the last two weeks.
					</Text>
				) : (
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Kind</TableHead>
								<TableHead>Agent, model and effort</TableHead>
								<TableHead>Attempts</TableHead>
								<TableHead>Verified success</TableHead>
								<TableHead>Cost per success</TableHead>
								<TableHead>Rounds</TableHead>
								<TableHead>Time per success</TableHead>
								<TableHead>Asked a person</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{rows.map((row) => {
								const now = row.thisWeek;
								const before = row.previousWeek;
								return (
									<TableRow
										key={`${row.workKind}:${row.tool}:${row.model}:${row.effort}`}
									>
										<TableCell>{row.workKind}</TableCell>
										<TableCell>
											{row.tool ? (AGENTS[row.tool] ?? row.tool) : "Unknown"}
											{row.model ? ` · ${row.model}` : ""}
											{row.effort ? ` · ${row.effort}` : ""}
										</TableCell>
										<TableCell>
											{weekCompare(
												String(now.attempts),
												String(before.attempts),
												before.attempts,
											)}
										</TableCell>
										<TableCell>
											{weekCompare(
												formatPercent(now.verifiedRate),
												formatPercent(before.verifiedRate),
												before.attempts,
											)}
										</TableCell>
										<TableCell>
											{weekCompare(
												formatUsd(now.costPerSuccessUsd),
												formatUsd(before.costPerSuccessUsd),
												before.attempts,
											)}
										</TableCell>
										<TableCell>
											{now.roundsPerSuccess === null
												? "Unknown"
												: formatNumber(now.roundsPerSuccess, {
														minimumFractionDigits: 1,
														maximumFractionDigits: 1,
													})}
										</TableCell>
										<TableCell>
											{formatDurationMs(now.timePerSuccessMs)}
										</TableCell>
										<TableCell>{formatPercent(now.personAskRate)}</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function PicksSection({
	picks,
}: {
	picks: GetRoutingModeResult["recentPicks"];
}) {
	return (
		<SettingsSection aria-label="Recent picks">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Recent picks</SectionTitle>
					<SectionDescription>
						What Clef picked for the last 20 tasks, under which mode, and why:
						each pick names its expected success, the bar the task's importance
						sets and the cost weighed. With too few verified results, or no
						frontier choice for high priority or high risk Work, the runner's
						routing rules decide.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				{picks.length === 0 ? (
					<Text as="p" tone="secondary">
						Clef has not picked an agent yet.
					</Text>
				) : (
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>When</TableHead>
								<TableHead>Task</TableHead>
								<TableHead>Mode</TableHead>
								<TableHead>Pick</TableHead>
								<TableHead>Why</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{picks.map((pick) => (
								<TableRow key={pick.id}>
									<TableCell>{absoluteTime(pick.at)}</TableCell>
									<TableCell>{pick.workTitle ?? "Untitled task"}</TableCell>
									<TableCell>
										{ROUTING_MODE_LABELS[pick.mode]} ({SOURCES[pick.modeSource]}
										)
									</TableCell>
									<TableCell>
										{pick.status === "ok" && pick.executor
											? `${AGENTS[pick.executor] ?? pick.executor} (${formatPercent(pick.likelihood)} expected success)`
											: "No answer"}
									</TableCell>
									<TableCell className="whitespace-normal">
										{pick.reason ?? "No reason recorded"}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
