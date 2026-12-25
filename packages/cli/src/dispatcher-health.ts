import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import * as z from "zod";
import {
	DispatcherAdmissionReferenceSchema,
	type DispatcherAdmissionReference,
	DispatcherSkipsSchema,
	HostAppNameSchema,
	ReportedProviderPauseSchema,
	ReportedProviderStatusSchema,
	type DispatcherIdle,
	type DispatcherReliability,
	type DispatcherSkips,
	type ReportedProviderPause,
	type ReportedProviderStatus,
	type SupervisorActivity,
	type SupervisorDutyHealth,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { logHealth, receiptActivity } from "./dispatcher-health-receipts";
import { dispatcherReliability } from "./dispatcher-health-record";
import {
	processAlive,
	readSource,
	safeReason,
} from "./dispatcher-health-source";
import { creditUseWithHeadroom } from "./allowance-credit-use";
import { planForecast } from "./allowance-forecast";
import { runnerPlanUsage } from "./lane-budget";
import { parseRoutingPolicy } from "./lane-routing";
import { agentCapabilities } from "./agent-adapters";
import { agentTraits } from "./agent-traits";
import { defaultRoutingPolicy } from "./lane-routing-defaults";
import type { ExecutorBudgets } from "./scheduler-budget";
import {
	readDutyStatuses,
	type SupervisorDutyStatus,
} from "./supervise-duty-status";
import { UUID_RE } from "./work-identity";

export interface LocalDispatcherHealth {
	workspace: string;
	organization: string;
	reporterId: string;
	executor: string;
	lane: string;
	running: boolean;
	observedAt: string;
	lastAdmissionAt: string | null;
	topReason: { reason: string; count: number } | null;
	duty?: SupervisorDutyHealth;
	cliVersion?: string;
	/** The name a tedi uses for this machine. */
	machineName?: string;
	/** The machine tools this machine accepts for this organization. */
	machineTools?: string[];
	/** The skill this runner reads as its standing rules on every pass. */
	rulesSkillId?: string;
}

export function supervisorTaskLaneId(id: string): string {
	return `task-${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
}

export function dispatcherReporterId(env: NodeJS.ProcessEnv): string {
	const root = join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"dispatchers",
	);
	return createHash("sha256")
		.update(`${hostname()}:${root}`)
		.digest("hex")
		.slice(0, 32);
}

export function supervisorDutyHealth(
	row: SupervisorDutyStatus,
	now: number,
): SupervisorDutyHealth {
	return {
		id: row.id,
		kind: row.kind,
		state: row.state,
		observedAt: row.observedAt,
		lastRunAt: row.lastRunAt,
		lastExitAt: row.lastExitAt,
		lastExitCode: row.lastExitCode,
		lastExecutor: row.lastExecutor,
		retryAt: row.retryAt,
		lastProblem: row.lastProblem,
		problemSince: row.problemSince ?? null,
		recentRestarts: row.restarts
			.filter((at) => at <= now && now - at < 3_600_000)
			.slice(-20)
			.map((at) => new Date(at).toISOString()),
		restartsLastHour: row.restarts.filter(
			(at) => at <= now && now - at < 3_600_000,
		).length,
	};
}

export function collectDispatcherHealth(
	env: NodeJS.ProcessEnv,
	now = Date.now(),
	/** Who this machine is to a tedi; the reporter passes it with each report. */
	machine?: {
		machineName: string;
		machineTools: string[];
		serving?: { workspace: string; organization: string };
	},
	previous?: ReadonlyMap<string, LocalDispatcherHealth>,
	/**
	 * Summing up what each runner is doing reads every receipt it kept, which
	 * can hold the event loop for minutes. Pass false when nothing shows it.
	 */
	withActivity = true,
): LocalDispatcherHealth[] {
	const root = join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"dispatchers",
	);
	const reporterId = dispatcherReporterId(env);
	const observedAt = new Date(now).toISOString();
	const reports: LocalDispatcherHealth[] = [];
	const activities = new Map<string, SupervisorActivity>();
	const latestAdmissions = new Map<string, DispatcherAdmissionReference>();
	const reliability = new Map<string, DispatcherReliability>();
	const idle = new Map<string, DispatcherIdle>();
	const skips = new Map<string, DispatcherSkips>();
	const providersByLane = new Map<string, ReportedProviderStatus[]>();
	const hostAppNames = new Map<string, string>();
	const holds = new Map<string, string | null>();
	const routingRevisions = new Map<string, number>();
	const pausesByLane = new Map<string, ReportedProviderPause[]>();
	const planUsageByLane = new Map<
		string,
		NonNullable<SupervisorDutyHealth["planUsage"]>
	>();
	const problemStarts = new Map<string, string>();
	const forecastsByLane = new Map<
		string,
		NonNullable<SupervisorDutyHealth["allowanceForecast"]>
	>();
	const creditUseByLane = new Map<
		string,
		NonNullable<SupervisorDutyHealth["creditUseWithHeadroom"]>
	>();
	for (const name of existsSync(root) ? readdirSync(root) : []) {
		const directory = join(root, name);
		try {
			const source = readSource(directory);
			if (!source) continue;
			const running = processAlive(source.pid);
			const pauses = z
				.array(ReportedProviderPauseSchema)
				.max(30)
				.safeParse(source.providerPauses);
			if (pauses.success && pauses.data.length)
				pausesByLane.set(name, pauses.data);
			const prior = previous?.get(name);
			const revision = source.appliedRoutingRevision;
			if (
				typeof revision === "number" &&
				Number.isSafeInteger(revision) &&
				revision >= 0
			)
				routingRevisions.set(name, revision);
			if (
				running &&
				(source.dispatcherHoldReason === null ||
					typeof source.dispatcherHoldReason === "string")
			)
				holds.set(name, source.dispatcherHoldReason);
			if (running) {
				try {
					const budgets = JSON.parse(
						readFileSync(join(directory, "budgets.state"), "utf8"),
					) as ExecutorBudgets;
					const planUsage = Object.fromEntries(
						Object.entries(budgets).flatMap(([executor, budget]) => {
							const reading =
								budget?.nativePlanUsage ?? runnerPlanUsage(budget);
							return reading ? [[executor, reading] as const] : [];
						}),
					);
					if (Object.keys(planUsage).length)
						planUsageByLane.set(name, planUsage);
					let policy = defaultRoutingPolicy;
					try {
						policy = parseRoutingPolicy(
							readFileSync(join(directory, "lane-routing.json"), "utf8"),
						);
					} catch {
						/* Forecast with default reserves until the policy is cached. */
					}
					const forecasts = Object.fromEntries(
						Object.entries(budgets).flatMap(([executor, budget]) =>
							budget?.windows?.length
								? [
										[
											executor,
											planForecast(policy, executor, budget, now),
										] as const,
									]
								: [],
						),
					);
					if (Object.keys(forecasts).length)
						forecastsByLane.set(name, forecasts);
				} catch {
					/* The dispatcher may not have sampled usage yet. */
				}
			}
			if (running) {
				const creditUse = creditUseWithHeadroom(directory, now);
				if (creditUse.picks || creditUse.belowMarginPicks)
					creditUseByLane.set(name, creditUse);
			}
			if (source.admissionPass?.since)
				problemStarts.set(name, source.admissionPass.since);
			// Live changes use the existing bounded snapshot for receipt and log history.
			// The regular full report still refreshes these legacy projections.
			const log = prior
				? {
						lastAdmissionAt: prior.lastAdmissionAt,
						topReason: prior.topReason,
						latestAdmission:
							!source.lastAdmissionAt ||
							(prior.lastAdmissionAt &&
								Date.parse(prior.lastAdmissionAt) >=
									Date.parse(source.lastAdmissionAt))
								? prior.duty?.latestAdmission
								: undefined,
					}
				: logHealth(
						directory,
						now,
						source.lastAdmissionAt,
						source.organization,
					);
			const savedAdmission = DispatcherAdmissionReferenceSchema.safeParse(
				source.latestAdmission,
			);
			const latestAdmission = savedAdmission.data ?? log.latestAdmission;
			if (latestAdmission) latestAdmissions.set(name, latestAdmission);
			const activity =
				prior?.duty?.activity ??
				(!prior && withActivity
					? receiptActivity(directory, source, now).activity
					: undefined);
			if (activity) activities.set(name, activity);
			const counts = dispatcherReliability(source, now);
			if (counts) reliability.set(name, counts);
			if (source.idle) idle.set(name, source.idle);
			const skipped = DispatcherSkipsSchema.safeParse(source.skips);
			if (running && skipped.success) skips.set(name, skipped.data);
			if (running && Array.isArray(source.providers)) {
				const parsed = z
					.array(ReportedProviderStatusSchema)
					.max(32)
					.safeParse(source.providers);
				if (parsed.success && parsed.data.length > 0)
					providersByLane.set(name, parsed.data);
			}
			const hostAppName = HostAppNameSchema.safeParse(source.t3Name);
			if (running && hostAppName.success)
				hostAppNames.set(name, hostAppName.data);
			const identityReason = Object.values(source.identityApprovals ?? {})[0];
			reports.push({
				workspace: source.workspace,
				organization: source.organization,
				reporterId,
				executor: source.executor,
				lane: basename(directory),
				cliVersion: source.cliVersion,
				running,
				observedAt,
				lastAdmissionAt:
					savedAdmission.success ||
					!log.lastAdmissionAt ||
					(source.lastAdmissionAt &&
						Date.parse(source.lastAdmissionAt) >
							Date.parse(log.lastAdmissionAt))
						? (source.lastAdmissionAt ?? null)
						: log.lastAdmissionAt,
				// A rules skill that admits nothing outranks any per-item reason.
				topReason:
					running && typeof identityReason === "string"
						? { reason: safeReason(identityReason), count: 1 }
						: running && typeof source.rulesProblem === "string"
							? { reason: source.rulesProblem.slice(0, 500), count: 1 }
							: running && source.admissionPass?.problem
								? { reason: source.admissionPass.problem, count: 1 }
								: log.topReason,
				...(typeof source.rulesSkillId === "string" &&
				UUID_RE.test(source.rulesSkillId)
					? { rulesSkillId: source.rulesSkillId }
					: {}),
			});
		} catch {}
	}
	try {
		for (const row of readDutyStatuses(env)) {
			const duty = supervisorDutyHealth(row, now);
			if (row.kind === "service") {
				const report = reports.find(
					(entry) =>
						entry.lane === row.id &&
						entry.organization === row.organization &&
						entry.workspace === row.workspace,
				);
				if (report)
					report.duty = {
						...duty,
						...(problemStarts.has(row.id)
							? { problemSince: problemStarts.get(row.id) }
							: {}),
						activity: activities.get(row.id),
						latestAdmission: latestAdmissions.get(row.id),
						dispatcherHoldReason: holds.get(row.id),
						providerPauses: pausesByLane.get(row.id),
						reliability: reliability.get(row.id),
						idle: idle.get(row.id),
						skips: skips.get(row.id),
						appliedRoutingRevision: routingRevisions.get(row.id),
						planUsage: planUsageByLane.get(row.id),
						allowanceForecast: forecastsByLane.get(row.id),
						creditUseWithHeadroom: creditUseByLane.get(row.id),
						...(providersByLane.has(row.id)
							? { providers: providersByLane.get(row.id) }
							: {}),
						...(hostAppNames.has(row.id)
							? { hostAppName: hostAppNames.get(row.id) }
							: {}),
					};
			} else {
				reports.push({
					workspace: row.workspace,
					organization: row.organization,
					reporterId,
					executor: row.lastExecutor ?? row.executor,
					lane: supervisorTaskLaneId(row.id),
					running: row.state === "running",
					observedAt: row.observedAt,
					lastAdmissionAt: null,
					topReason: null,
					duty,
				});
			}
		}
	} catch {
		// Missing duty history must not suppress the independent dispatcher observations.
	}
	for (const report of reports) {
		const revision = routingRevisions.get(report.lane);
		if (
			!report.duty &&
			(revision !== undefined ||
				latestAdmissions.has(report.lane) ||
				(report.running &&
					(holds.has(report.lane) ||
						skips.has(report.lane) ||
						providersByLane.has(report.lane))))
		) {
			report.duty = {
				id: report.lane,
				kind: "service",
				state: report.running ? "running" : "stopped",
				observedAt,
				lastRunAt: null,
				lastExitAt: null,
				lastExitCode: null,
				lastExecutor: report.executor,
				restartsLastHour: 0,
				retryAt: null,
				lastProblem: null,
				appliedRoutingRevision: revision,
				dispatcherHoldReason: holds.get(report.lane),
				latestAdmission: latestAdmissions.get(report.lane),
				skips: skips.get(report.lane),
				providers: providersByLane.get(report.lane),
				providerPauses: pausesByLane.get(report.lane),
			};
		}
		if (!machine) continue;
		report.machineName = machine.machineName;
		if (report.running && report.duty) {
			try {
				const policy = parseRoutingPolicy(
					readFileSync(join(root, report.lane, "lane-routing.json"), "utf8"),
				);
				const routes: NonNullable<SupervisorDutyHealth["desktopRoutes"]> = [];
				for (const rule of policy.rules)
					for (const route of rule.routes) {
						const executor = route.executor;
						const traits = agentTraits(executor);
						if (
							traits.remoteTurn ||
							traits.hostedMultiProvider ||
							!agentCapabilities(executor)
						)
							continue;
						const configured = new Set([
							...(route.capabilities ?? []),
							...(policy.tools?.[executor]?.menu ?? []).flatMap(
								(choice) => choice.capabilities ?? [],
							),
						]);
						for (const capability of ["browser", "computer-use"] as const) {
							if (
								capability === "computer-use" &&
								env.TEDIX_RUNNER_COMPUTER_USE !== "1"
							)
								continue;
							if (
								!configured.has(capability) &&
								!(capability === "browser" && configured.has("browser-use"))
							)
								continue;
							if (
								!routes.some(
									(r) => r.executor === executor && r.capability === capability,
								)
							)
								routes.push({ executor, capability });
						}
					}
				if (routes.length) report.duty.desktopRoutes = routes.slice(0, 100);
			} catch {
				// An absent or unreadable local policy cannot attest a desktop route.
			}
		}
		// Only the organization whose runner answers the calls is offered them.
		report.machineTools =
			machine.serving?.organization === report.organization &&
			machine.serving.workspace === report.workspace
				? machine.machineTools
				: [];
	}
	return reports.sort(
		(a, b) =>
			a.organization.localeCompare(b.organization) ||
			a.executor.localeCompare(b.executor) ||
			a.lane.localeCompare(b.lane),
	);
}

/**
 * The supervisor's own heartbeat, one row per organization it serves. Tedix
 * OS shows the supervisor as down when these stop, which is also what a
 * failed sign-in looks like from outside.
 */
export function collectSupervisorBeats(
	env: NodeJS.ProcessEnv,
	now = Date.now(),
): LocalDispatcherHealth[] {
	const reporterId = dispatcherReporterId(env);
	const observedAt = new Date(now).toISOString();
	const scopes = new Map<string, { workspace: string; organization: string }>();
	for (const report of collectDispatcherHealth(
		env,
		now,
		undefined,
		undefined,
		false,
	))
		scopes.set(`${report.organization}\0${report.workspace}`, report);
	return [...scopes.values()].map(({ workspace, organization }) => ({
		workspace,
		organization,
		reporterId,
		executor: "supervisor",
		lane: "supervisor",
		running: true,
		observedAt,
		lastAdmissionAt: null,
		topReason: null,
	}));
}
