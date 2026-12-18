import { RoutingHistory } from "@/components/routing-history";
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
import { errorMessage } from "@/lib/orpc-error";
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
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { ListState } from "@/components/list-state";
import { RoutingProfilePanel } from "@/components/routing-profile-panel";
import { RunnerPolicyPanel } from "@/components/runner-policy-panel";
import { RunnersNowBlock } from "@/components/runners-now-block";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, formatDurationMs } from "@/lib/time";

const MODES = (["adaptive", "quality", "economy"] as const).map((value) => ({
	value,
	label: ROUTING_MODE_LABELS[value],
}));
const AGENTS: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	cursor: "Cursor",
	opencode: "OpenCode",
	devin: "Devin",
	t3: "T3",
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
 * Routing mode for the organization: how the nightly retune trades
 * quality against cost (Clef's live pick ignores it), project and Work Item pins, routing history, and cost per success with its trend. Owners edit; other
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
		<Tabs defaultValue="rules" className="gap-4">
			<RunnersNowBlock />
			<TabsList aria-label="Routing sections" variant="line">
				<TabsTrigger value="rules">Rules</TabsTrigger>
				<TabsTrigger value="preferences">Preferences</TabsTrigger>
				<TabsTrigger value="results">Results</TabsTrigger>
				<TabsTrigger value="decisions">Decisions</TabsTrigger>
				<TabsTrigger value="history">Policy history</TabsTrigger>
			</TabsList>
			<TabsContent value="rules">
				<RunnerPolicyPanel canEdit={data?.canEdit ?? false} section="rules" />
			</TabsContent>
			<TabsContent value="preferences" className="space-y-6">
				<ListState
					query={state}
					label="routing mode"
					isEmpty={false}
					empty={null}
				>
					{data && (
						<>
							{change.error && (
								<Alert variant="destructive">
									<AlertTitle>Routing mode was not changed</AlertTitle>
									<AlertDescription>
										{errorMessage(
											change.error,
											"The change could not be saved. Try again.",
										)}
									</AlertDescription>
								</Alert>
							)}
							<ModeSection
								data={data}
								busy={change.isPending}
								onChange={(input) => change.mutate(input)}
							/>
							<RoutingProfilePanel />
							<PinsSection
								data={data}
								busy={change.isPending}
								onChange={change.mutate}
							/>
						</>
					)}
				</ListState>
			</TabsContent>
			<TabsContent value="results" className="space-y-6">
				<ListState
					query={state}
					label="routing mode"
					isEmpty={false}
					empty={null}
				>
					{data && (
						<>
							<OutcomesSection outcomes={data.outcomes} />
							<KindOutcomesSection rows={data.outcomes.byKind} />
							<TaskLabelReport />
						</>
					)}
				</ListState>
			</TabsContent>
			<TabsContent value="decisions">
				<RoutingHistory />
			</TabsContent>
			<TabsContent value="history">
				<RunnerPolicyPanel canEdit={data?.canEdit ?? false} section="history" />
			</TabsContent>
		</Tabs>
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
						Used only by the nightly retune, which reorders the agents in your
						routing rules. It does not change which agent Clef picks for a task.
						Pins on a project or Work Item override it.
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
	onChange: (
		input: SetRoutingModeInput,
		options?: { onSuccess: () => void },
	) => void;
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
							onChange(
								{ scope, scopeId: id, mode },
								{
									onSuccess: () =>
										setScopeId((current) =>
											current === scopeId ? "" : current,
										),
								},
							);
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
						From recorded Work runs. Cost counts only runs that reported usage;
						a landed task is not proof its result is correct.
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
						description={`${month?.succeeded ?? 0} of ${month?.attempts ?? 0} runs`}
					/>
				</MetricGrid>
				{outcomes.agents.length > 0 && (
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Agent and model, 30 days</TableHead>
								<TableHead>Runs</TableHead>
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

function TaskLabelReport() {
	const query = useQuery(
		osQuery.routingMode.get.queryOptions({
			input: { includeTaskLabels: true },
		}),
	);
	const groups = query.data?.outcomes.taskLabels?.groups ?? [];
	return (
		<SettingsSection aria-label="Task labels over 30 days">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Task labels over 30 days</SectionTitle>
					<SectionDescription>
						Check where Clef repeatedly assigned the wrong label for a class of
						Work. Observed labels use committed changes and model output. For
						effort, the prediction is Clef’s size estimate. Only runs with both
						labels count toward agreement.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				<ListState
					query={query}
					label="task labels"
					isEmpty={groups.length === 0}
					empty={<Text>No task label comparisons yet.</Text>}
				>
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Work class and kind</TableHead>
								<TableHead>Label</TableHead>
								<TableHead>Agreement</TableHead>
								<TableHead>Predicted → observed</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{groups.map((group) => (
								<TableRow
									key={JSON.stringify([
										group.workClass,
										group.workKind,
										group.dimension,
									])}
								>
									<TableCell className="capitalize">
										{group.workClass ?? "No class set"} · {group.workKind}
									</TableCell>
									<TableCell className="capitalize">
										{group.dimension}
									</TableCell>
									<TableCell>
										{formatPercent(group.agreementRate)} (
										{formatNumber(group.matched)} of{" "}
										{formatNumber(group.compared)})
									</TableCell>
									<TableCell>
										<ul>
											{group.comparisons.map((pair) => (
												<li
													key={JSON.stringify([pair.predicted, pair.realized])}
												>
													{pair.predicted.replaceAll("-", " ")} →{" "}
													{pair.realized?.replaceAll("-", " ") ??
														"Not recorded"}{" "}
													({formatNumber(pair.attempts)})
												</li>
											))}
										</ul>
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</ListState>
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
						with the 7 days before in brackets. Verified success counts runs
						that succeeded and were not redone later. Rounds is the average try
						number of a success. Asked a person is the share of tasks that
						stopped to wait on someone. A small number of runs are not proof of
						strength or weakness.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				{rows.length === 0 ? (
					<Text as="p" tone="secondary">
						No Work runs finished in the last two weeks.
					</Text>
				) : (
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Kind</TableHead>
								<TableHead>Agent, model and effort</TableHead>
								<TableHead>Runs</TableHead>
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
											{row.tool
												? (AGENTS[row.tool] ?? row.tool)
												: "No agent recorded"}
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
												? "No successful runs"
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
