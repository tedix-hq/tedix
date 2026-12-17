import { agentTraits } from "./agent-traits";
import {
	type RunnerCapability,
	type RunnerModelChoice,
	type RunnerRoutingPick,
	runnerChoiceEffort,
	runnerRoutingPickSchema,
} from "@tedix/api-contract/schemas/runner-routing";
import { type ChooseWorkToolResult } from "@tedix/api-contract/schemas/work-tool-choice";
import {
	localWorkExecutorReference,
	laneDispatchModelRequirement,
} from "@tedix/api-contract/schemas/work-execution";
import { type WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { taskDifficulty } from "@tedix/api-contract/utils/runner-task-difficulty";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	executorName,
	policyExecutors,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import { routeLocalWork } from "./scheduler-placement";
import { routeOffer, routePool, ruleFor } from "./lane-route-pool";
import { backoffEta } from "./scheduler-pacing";
import { runnersForWork } from "./supervise-runner-records";
import { type ToolLoad } from "./lane-tool-load";
import { type Receipt } from "./lane-receipts";
import {
	type DispatchItem,
	routingLabels,
	failedRoutingAttempt,
	likelyPercent,
	toolChoiceKey,
	assignedExecutor,
	dispatchPlan,
	keepsItsTool,
	loadNote,
} from "./lane-dispatch-skips";
import { readReadinessProjection } from "./lane-dispatch-gateway";
import { recordCreditUseWithHeadroom } from "./allowance-credit-use";
import type { WorkRunner } from "./work-runner";

const ROUTING_RETRY_MINUTES = [5, 15, 60] as const;
const REFUSED_MOVE = /\bNOT_READY\b|not startable|\bCONFLICT\b/i;

/** Drop allowance forecasts for an API that does not accept them. */
function withoutAllowance<T extends { load?: { providerCapacity?: unknown } }>(
	tools: readonly T[],
) {
	return tools.map((tool) =>
		Array.isArray(tool.load?.providerCapacity)
			? {
					...tool,
					load: {
						...tool.load,
						providerCapacity: tool.load.providerCapacity.map((entry) => {
							if (!isRecord(entry)) return entry;
							const { allowance: _allowance, ...rest } = entry;
							return rest;
						}),
					},
				}
			: tool,
	);
}

type RoutingHold = {
	menu: string;
	failures: number;
	retryAt: number;
	noted: boolean;
	moveRefused?: boolean;
	/** Legacy refusal flags persisted by older runners. */
	fenced?: boolean;
	state?: string;
};

function isMoveRefused(hold: RoutingHold | undefined) {
	return hold?.moveRefused || hold?.fenced || hold?.state !== undefined;
}

/**
 * What Clef would pick if offered every route that can run now, recorded on
 * the Runner choice beside the live pick from the rules while the runner
 * policy's routeOffer is "shadow".
 */
type RoutingShadow = {
	offer: "all";
	/** Choices the rules offered, and choices from every route. */
	liveChoices: number;
	choices: number;
	sameOffer: boolean;
	agrees: boolean;
	status?: "ok" | "unavailable" | "failed";
	selected?: {
		executor: LocalExecutor;
		model: string | null;
		effort: string | null;
	} | null;
	reason?: string;
};

export class RunnerToolChoice {
	constructor(private readonly host: ReturnType<WorkRunner["placementHost"]>) {}

	/** Work revisions whose tool was already decided by Clef or the rules. */
	private toolChoices?: Map<string, unknown>;

	private routingHolds?: Map<string, RoutingHold>;
	private readonly pendingMoves = new Set<string>();

	/** Work revisions already told that every tool for them is unavailable. */
	private limitNotes?: Set<string>;

	/** Until then the API predates allowance pacing, so ask with configured order. */
	private legacyChooseToolUntil = 0;

	canChooseSettings(item: DispatchItem, policy: RoutingPolicy) {
		return (
			!laneDispatchModelRequirement(item.metadata?.laneDispatch) &&
			!policy.workModels?.some((pin) => pin.workItemId === item.id)
		);
	}

	private routingWork(item: DispatchItem) {
		const { tags, size } = item.metadata ?? {};
		return {
			...routingLabels(item),
			tags: Array.isArray(tags)
				? tags.filter((tag): tag is string => typeof tag === "string")
				: [],
			size: typeof size === "string" ? size : undefined,
			deadline: item.deadline ?? item.dueDate ?? undefined,
		};
	}

	private routingRule(item: DispatchItem, policy: RoutingPolicy) {
		return ruleFor(this.routingWork(item), policy);
	}

	/** The routes a pick may come from: the matching rule's, or all. */
	private routingRoutes(
		item: DispatchItem,
		policy: RoutingPolicy,
		offer: "rules" | "all",
	) {
		return offer === "all"
			? routePool(this.routingWork(item), policy).routes
			: this.routingRule(item, policy).routes;
	}

	private routeMenuChoice(
		item: DispatchItem,
		executor: LocalExecutor,
		modelChoice: RunnerModelChoice | undefined,
		policy: RoutingPolicy,
		paceFallbackMenu?: readonly RunnerModelChoice[],
		load?: Record<LocalExecutor, ToolLoad>,
		offer?: "rules" | "all",
		onRejected?: (reason: string) => void,
	) {
		if (
			agentTraits(executor).requiresPolicyWorkspaceModel &&
			modelChoice &&
			modelChoice.model !== policy.tedi
		) {
			onRejected?.(
				`this executor requires the configured workspace model ${policy.tedi}`,
			);
			return undefined;
		}
		try {
			const route = this.host.offers.route(item, executor, policy, {
				stick: true,
				modelChoice,
				paceFallbackMenu,
				load,
				offer,
			});
			return route.executor === executor ? route : undefined;
		} catch (error) {
			onRejected?.(String(error).slice(0, 200));
			return undefined;
		}
	}

	private clefMenu(
		item: DispatchItem,
		policy: RoutingPolicy,
		executor: LocalExecutor,
		offer = this.host.offers.liveOffer(policy),
	) {
		return (
			policy.tools?.[executor]?.menu ??
			this.routingRoutes(item, policy, offer).flatMap(
				(route): RunnerModelChoice[] =>
					route.executor === executor && route.model
						? [
								{
									model: route.model,
									effort: route.effort,
									options: route.options,
									difficulty: route.tier,
								},
							]
						: [],
			)
		);
	}

	routeWithPick(
		item: DispatchItem,
		policy: RoutingPolicy,
		previous?: Receipt,
		failedAttemptId = failedRoutingAttempt(previous),
	) {
		if (!this.canChooseSettings(item, policy)) return {};
		const reassignment = item.metadata?.idleReassignment;
		const key = toolChoiceKey(item, failedAttemptId);
		let saved = this.toolChoices?.get(key);
		// A runner can still remember sending this revision away. Honor a
		// handoff back to it only if the choice postdates the failed Attempt.
		if (
			(!isRecord(saved) || saved.executor !== assignedExecutor(item)) &&
			isRecord(reassignment) &&
			reassignment.version === item.version &&
			reassignment.reason === "chosen" &&
			typeof reassignment.to === "string" &&
			reassignment.to === assignedExecutor(item) &&
			(!failedAttemptId ||
				(previous?.attemptId === failedAttemptId &&
					previous.retentionSettledAt !== undefined &&
					typeof reassignment.at === "string" &&
					Date.parse(reassignment.at) > previous.retentionSettledAt))
		)
			saved = reassignment.routingPick;
		const parsed = runnerRoutingPickSchema.safeParse(saved);
		if (!parsed.success || parsed.data.executor !== assignedExecutor(item))
			return {};
		const pick = parsed.data;
		const menu = this.clefMenu(item, policy, pick.executor);
		const settings = menu.find(
			(choice) =>
				choice.model === pick.model &&
				(runnerChoiceEffort(choice) ?? null) === pick.effort,
		);
		const load = this.host.offers.toolLoad(Date.now());
		let route =
			(settings || (pick.model === null && menu.length === 0)) &&
			this.routeMenuChoice(
				item,
				pick.executor,
				settings,
				policy,
				undefined,
				load,
			);
		if (
			route &&
			route.paceFallbackChoice &&
			route.paceFallbackChoice !== settings
		)
			route = undefined;
		if (!route && settings && agentTraits(pick.executor).hostedMultiProvider) {
			// A picked lower tier can still be eligible through its higher tier.
			for (const choice of menu) {
				if (choice === settings) continue;
				const fallback = this.routeMenuChoice(
					item,
					pick.executor,
					choice,
					policy,
					menu,
					load,
				);
				if (fallback?.paceFallbackChoice === settings) {
					route = fallback;
					break;
				}
			}
		}
		return route ? { route, pick } : {};
	}

	/**
	 * The executors with a runner on this machine for the Work's project, when
	 * the project has runners of its own (such as an ops checkout); undefined
	 * when any runner may take it. On 12 Dec 2026 Clef moved ops Work to Codex,
	 * whose runner uses the source checkout; it moved back every 5 minutes and
	 * never started. A project-scoped any-local runner names no executor.
	 */
	private projectRunnerExecutors(
		item: DispatchItem,
	): ReadonlySet<string> | undefined {
		if (!item.projectId) return undefined;
		const scope = this.host.options.scope;
		const workspace = scope.indexOf("--workspace");
		let duties: ReturnType<typeof runnersForWork>;
		try {
			duties = runnersForWork(
				this.host.deps.runners(this.host.ownerEnv),
				scope[scope.indexOf("--organization") + 1]!,
				item.projectId,
				workspace < 0 ? undefined : scope[workspace + 1],
			);
		} catch {
			return undefined;
		}
		const named = duties.filter(
			(duty) =>
				duty.project === item.projectId && duty.executor !== "any-local",
		);
		return named.length
			? new Set(named.map((duty) => duty.executor))
			: undefined;
	}

	async moveIdle(
		item: DispatchItem,
		executor: LocalExecutor,
		detail: string,
		now: number,
		pick?: RunnerRoutingPick,
	): Promise<
		| { item: DispatchItem; alreadyMoved?: true }
		| { reason: string; refused?: true }
	> {
		const key = toolChoiceKey(item);
		if (isMoveRefused(this.routingHold(item)))
			return { reason: "Reassignment was refused for this Work revision" };
		if (this.pendingMoves.has(key))
			return {
				reason: "Reassignment is already pending for this Work revision",
			};
		this.pendingMoves.add(key);
		try {
			const rows = await readReadinessProjection(this.host.call, [item.id]);
			const row = rows.find(({ workItem }) => workItem.id === item.id);
			if (!row || row.workItem.version !== item.version)
				return {
					reason: "Work changed or was missing during the readiness check",
				};
			const { readiness } = row;
			if (readiness.reassignmentWait || readiness.ready !== true)
				return {
					reason:
						readiness.reassignmentWait ??
						readiness.reasons?.[0]?.detail ??
						"Work is not ready for reassignment",
				};

			const from = item.executorId ?? String(assignedExecutor(item));
			try {
				const updated = await this.host.call<DispatchItem>([
					"work",
					"edit",
					item.id,
					"--input",
					JSON.stringify({
						executorReference: localWorkExecutorReference(executor),
						expectedWorkItemVersion: item.version,
						idleReassignment: {
							fromExecutor: from,
							unavailableSince: new Date(now).toISOString(),
							minimumIdleMinutes: 1,
							reason: "chosen",
							detail,
							...(pick && { routingPick: pick }),
						},
					}),
				]);
				return { item: updated };
			} catch (error) {
				const reason = `Reassignment from ${from} to ${executor} was refused. ${String(error).slice(0, 500)}`;
				if (!REFUSED_MOVE.test(String(error))) return { reason };
				await this.holdRouting(item, "", reason, true);
				if (/Work executor changed before reassignment/i.test(String(error))) {
					const fresh = await this.host
						.call<{ workItem?: DispatchItem }>(["work", "get", item.id])
						.catch(() => undefined);
					if (
						fresh?.workItem?.version === item.version &&
						assignedExecutor(fresh.workItem) === executor
					)
						return { item: fresh.workItem, alreadyMoved: true };
				}
				return { reason, refused: true };
			}
		} catch (error) {
			return {
				reason: `Could not check reassignment readiness: ${String(error).slice(0, 500)}`,
			};
		} finally {
			this.pendingMoves.delete(key);
		}
	}

	/**
	 * The server picks a tool and model from the routes available now. A saved
	 * choice is reused while eligible, until the Work retries. Returns the
	 * updated Work when it moved to another tool, false when it can start on
	 * its current tool, and null when it must wait for a later pass.
	 */
	async chooseTool(
		item: DispatchItem,
		previous?: Receipt,
		eligible: readonly LocalExecutor[] = policyExecutors(this.host.policy),
		failedAttemptId = failedRoutingAttempt(previous),
		refusedMove?: { menu: string; reason: string },
	): Promise<DispatchItem | false | null> {
		if (
			item.dispatchState === "held" ||
			dispatchPlan(item).data?.state === "held"
		)
			return null;
		const from = String(assignedExecutor(item));
		if (!this.canChooseSettings(item, this.host.policy)) return false;
		const served = this.projectRunnerExecutors(item);
		if (served) eligible = eligible.filter((executor) => served.has(executor));
		const hold = this.routingHold(item);
		if (isMoveRefused(hold)) {
			eligible = eligible.filter((executor) => executor === from);
			if (eligible.length === 0) return null;
		}
		const key = toolChoiceKey(item, failedAttemptId);
		const file = join(this.host.directory, "tool-choices.state");
		if (!this.toolChoices) {
			try {
				const saved = JSON.parse(readFileSync(file, "utf8")) as Array<
					string | [string, RunnerRoutingPick | null]
				>;
				this.toolChoices = new Map(
					saved.map((entry) =>
						typeof entry === "string" ? [entry, null] : entry,
					),
				);
			} catch {
				this.toolChoices = new Map();
			}
		}
		const saved = this.routeWithPick(
			item,
			this.host.policy,
			previous,
			failedAttemptId,
		);
		if (saved.route && eligible.includes(saved.route.executor)) return false;
		const remember = (pick: RunnerRoutingPick) => {
			this.toolChoices!.set(key, pick);
			writeFileSync(file, JSON.stringify([...this.toolChoices!].slice(-1000)), {
				mode: 0o600,
			});
		};
		const metadata = item.metadata ?? {};
		const labels = {
			size: typeof metadata.size === "string" ? metadata.size : undefined,
			...routingLabels(item),
			tags: Array.isArray(metadata.tags)
				? metadata.tags.filter((tag): tag is string => typeof tag === "string")
				: [],
			deadline: item.deadline ?? item.dueDate ?? undefined,
		};
		const difficulty = taskDifficulty(labels);
		const now = Date.now();
		const load = this.host.offers.toolLoad(now);
		const pressure = ({
			pace,
			creditPace,
		}: ReturnType<typeof routeLocalWork>) =>
			creditPace?.ahead
				? 1
				: pace && pace.allowedPercent > 0
					? Math.min(
							1,
							Math.max(0, (pace.usedPercent / pace.allowedPercent - 0.7) / 0.3),
						)
					: 0;
		/** The routes that can run now, from the matching rule or every rule. */
		const buildOffer = (offer: "rules" | "all") => {
			const configuredRoutes = this.routingRoutes(
				item,
				this.host.policy,
				offer,
			);
			const eligibleExecutors = new Set(
				configuredRoutes.map((route) => route.executor),
			);
			const executorOrder = new Map<LocalExecutor, number>();
			for (const route of configuredRoutes)
				if (!executorOrder.has(route.executor))
					executorOrder.set(route.executor, executorOrder.size);
			const menus = new Map<
				LocalExecutor,
				readonly (RunnerModelChoice | undefined)[]
			>();
			const unavailable: { route: string; why: string }[] = [];
			const toolCapabilities = new Map<LocalExecutor, RunnerCapability[]>();
			const pacePressure = new Map<LocalExecutor, number[]>();
			const providerCapacity = new Map<
				LocalExecutor,
				(NonNullable<
					ReturnType<typeof routeLocalWork>["providerCapacity"]
				> | null)[]
			>();
			const orderedExecutors = [...new Set(eligible)].sort(
				(left, right) =>
					(executorOrder.get(left) ?? Number.MAX_SAFE_INTEGER) -
					(executorOrder.get(right) ?? Number.MAX_SAFE_INTEGER),
			);
			for (const executor of orderedExecutors) {
				if (keepsItsTool(item) && executor !== from) {
					unavailable.push({
						route: executor,
						why: "Work is kept on its assigned executor",
					});
					continue;
				}
				if (!eligibleExecutors.has(executor) && executor !== from) continue;
				const tool = this.host.policy.tools?.[executor];
				const baseMenu = this.clefMenu(item, this.host.policy, executor, offer);
				const menu = baseMenu
					.map((settings, index) => ({ settings, index }))
					.sort((left, right) => {
						const tierRank = (settings: RunnerModelChoice | undefined) =>
							settings?.difficulty === difficulty
								? 0
								: settings?.difficulty === undefined
									? 1
									: 2;
						return (
							tierRank(left.settings) - tierRank(right.settings) ||
							left.index - right.index
						);
					})
					.map(({ settings }) => settings);
				if (!this.host.hasToolCapacity(executor, load, now)) {
					for (const settings of menu)
						unavailable.push({
							route: `${executor}${settings ? `/${settings.model}` : ""}`,
							why: "runner has no available tool capacity",
						});
					continue;
				}
				const choices = new Map<
					RunnerModelChoice,
					ReturnType<typeof routeLocalWork>
				>();
				for (const settings of menu) {
					const route = this.routeMenuChoice(
						item,
						executor,
						settings,
						this.host.policy,
						menu,
						load,
						offer,
						(reason) =>
							unavailable.push({
								route: `${executor}${settings ? `/${settings.model}` : ""}`,
								why: reason,
							}),
					);
					if (route) choices.set(route.paceFallbackChoice ?? settings, route);
				}
				if (choices.size) {
					menus.set(
						executor,
						[...choices].map(([settings, route]) => ({
							...settings,
							capabilities: route.placementCapabilities,
						})),
					);
					const routes = [...choices.values()];
					const pressures = routes.map(pressure);
					if (routes.some((route) => route.providerCapacity))
						providerCapacity.set(
							executor,
							routes.map((route) => route.providerCapacity ?? null),
						);
					if (pressures.some((value) => value > 0))
						pacePressure.set(executor, pressures);
				} else if (
					!tool?.menu &&
					!menu.length &&
					!agentTraits(executor).hostedMultiProvider
				) {
					const route = this.routeMenuChoice(
						item,
						executor,
						undefined,
						this.host.policy,
						undefined,
						load,
						offer,
						(reason) => unavailable.push({ route: executor, why: reason }),
					);
					if (!route) continue;
					menus.set(executor, [undefined]);
					toolCapabilities.set(executor, route.placementCapabilities);
					if (route.providerCapacity)
						providerCapacity.set(executor, [route.providerCapacity]);
					const value = pressure(route);
					if (value > 0) pacePressure.set(executor, [value]);
				}
			}
			const offered = [...menus.keys()];
			return {
				candidates: [...menus].flatMap(([executor, menu]) =>
					menu.map((settings) => ({ executor, settings })),
				),
				unavailable,
				tools: offered.map((executor) => {
					const budget = this.host.budgets[executor];
					const toolLoad = load[executor];
					return {
						executor,
						capabilities: toolCapabilities.get(executor),
						menu: menus.get(executor)?.[0] ? menus.get(executor) : undefined,
						strengths:
							this.host.policy.tools?.[executor]?.strengths ??
							executorName(executor, this.host.policy),
						examples: this.host.policy.tools?.[executor]?.examples ?? [],
						load: {
							running: toolLoad?.running ?? 0,
							waiting: toolLoad?.waiting ?? 0,
							allowanceLeftPercent:
								budget?.remainingPercent !== undefined
									? Math.max(0, Math.min(100, budget.remainingPercent))
									: null,
							resetsAt:
								budget?.resetAt && budget.resetAt > now
									? new Date(budget.resetAt).toISOString()
									: null,
							...(pacePressure.has(executor)
								? { pacePressure: pacePressure.get(executor) }
								: {}),
							...(providerCapacity.has(executor)
								? { providerCapacity: providerCapacity.get(executor) }
								: {}),
							recent: toolLoad?.recent.total ? toolLoad.recent : null,
						},
					};
				}),
			};
		};
		const live = buildOffer(this.host.offers.liveOffer());
		const { candidates } = live;
		const menu =
			refusedMove?.menu ??
			createHash("sha256")
				.update(
					JSON.stringify(
						candidates
							.map(({ executor, settings }) =>
								JSON.stringify([executor, settings]),
							)
							.sort(),
					),
				)
				.digest("hex");
		if (!refusedMove && hold?.menu === menu && now < hold.retryAt) return null;
		if (candidates.length === 0) {
			const reason =
				(!refusedMove && this.toolsUnavailable(item)?.text) ||
				(item.workKind === "browser"
					? "No browser-capable route with eligible model settings and available capacity was offered."
					: "No route with eligible model settings and available capacity was offered.");
			await this.holdRouting(
				item,
				menu,
				refusedMove ? `${refusedMove.reason} ${reason}` : reason,
			);
			return null;
		}
		const ask = async ({ tools = live.tools, shadow = false } = {}) => {
			const request = (legacy: boolean) =>
				this.host.call<ChooseWorkToolResult>([
					"work",
					"choose-tool",
					"--input",
					JSON.stringify({
						workItemId: item.id,
						workVersion: item.version,
						...(failedAttemptId ? { afterAttemptId: failedAttemptId } : {}),
						title: item.title.slice(0, 500),
						description: (item.description ?? "").slice(0, 4_000),
						workKind: item.workKind,
						riskLevel: routingLabels(item).risk,
						priority: item.priority,
						size: typeof metadata.size === "string" ? metadata.size : undefined,
						...(legacy
							? { preferConfiguredOrder: true }
							: { allowancePacing: true }),
						tags: Array.isArray(metadata.tags)
							? metadata.tags
									.filter((tag): tag is string => typeof tag === "string")
									.slice(0, 20)
							: [],
						tools: legacy ? withoutAllowance(tools) : tools,
						...(shadow ? { shadow: true } : {}),
					}),
				]);
			try {
				if (Date.now() >= this.legacyChooseToolUntil)
					try {
						return await request(false);
					} catch (error) {
						// An API from before allowance pacing rejects its fields.
						if (!/unrecognized|allowance/i.test(String(error))) throw error;
						this.legacyChooseToolUntil = Date.now() + 60 * 60_000;
					}
				return await request(true);
			} catch (error) {
				this.host.log(
					"tool-choice",
					item.id,
					`${shadow ? "Shadow " : ""}Clef request failed: ${String(error).slice(0, 120)}`,
				);
				return undefined;
			}
		};
		const matchIn = (
			offer: typeof candidates,
			answer: ChooseWorkToolResult | undefined,
		) =>
			answer?.status === "ok"
				? offer.find(
						({ executor, settings }) =>
							executor === answer.executor &&
							(settings
								? settings.model === answer.selectedModel &&
									(runnerChoiceEffort(settings) ?? null) === answer.effort
								: answer.selectedModel === undefined &&
									answer.effort === undefined),
					)
				: undefined;
		const reviewLane = this.host.offers.reviewExcludedLane(item);
		const differentTools = live.tools.filter(
			({ executor }) => executor !== reviewLane,
		);
		const differentCandidates = candidates.filter(
			({ executor }) => executor !== reviewLane,
		);
		const preferDifferent =
			differentTools.length > 0 && differentTools.length < live.tools.length;
		// Prefer a different harness only among runnable choices. If Clef
		// cannot use the preferred routes, offer the remaining fallback too.
		let answer = preferDifferent
			? await ask({ tools: differentTools })
			: undefined;
		let target = matchIn(differentCandidates, answer);
		let selectedCandidates = differentCandidates;
		if (!target) {
			selectedCandidates = candidates;
			answer = await ask();
			target = matchIn(candidates, answer);
		}
		if (!target && answer?.status === "ok") {
			this.host.log(
				"tool-choice",
				item.id,
				"Clef picked outside the offered menu; asking again with the same menu",
			);
			answer = await ask();
			target = matchIn(candidates, answer);
		}
		if (!target || !answer) {
			const reason = [
				refusedMove
					? `${refusedMove.reason} Clef returned no eligible route for the assigned executor.`
					: "Clef returned no eligible route.",
				answer?.reason ?? answer?.scoring?.summary,
			]
				.filter(Boolean)
				.join(" ");
			await this.holdRouting(item, menu, reason);
			return null;
		}
		const offered = [
			...new Set(selectedCandidates.map(({ executor }) => executor)),
		];
		const hostedChoices: string[] = [];
		const shadow =
			!refusedMove && routeOffer(this.host.policy) === "shadow"
				? await (async (): Promise<RoutingShadow> => {
						const all = buildOffer("all");
						for (const { executor, settings } of all.candidates) {
							if (!settings || !agentTraits(executor).hostedMultiProvider)
								continue;
							const effort = runnerChoiceEffort(settings);
							hostedChoices.push(
								`${executor}/${settings.model}${effort ? ` (${effort})` : ""}`,
							);
						}
						const keys = (offer: typeof candidates) =>
							JSON.stringify(
								offer
									.map(({ executor, settings }) =>
										JSON.stringify([
											executor,
											settings?.model ?? null,
											settings ? (runnerChoiceEffort(settings) ?? null) : null,
										]),
									)
									.sort(),
							);
						const base = {
							offer: "all" as const,
							liveChoices: selectedCandidates.length,
							choices: all.candidates.length,
						};
						// The same offer gets the same pick; only a wider one is asked.
						if (keys(all.candidates) === keys(selectedCandidates))
							return { ...base, sameOffer: true, agrees: true };
						const reply = all.candidates.length
							? await ask({ tools: all.tools, shadow: true })
							: undefined;
						const picked = matchIn(all.candidates, reply);
						const selected = picked
							? {
									executor: picked.executor,
									model: picked.settings?.model ?? null,
									effort: picked.settings
										? (runnerChoiceEffort(picked.settings) ?? null)
										: null,
								}
							: null;
						return {
							...base,
							sameOffer: false,
							status: reply?.status ?? "failed",
							selected,
							agrees:
								!!picked &&
								picked.executor === target!.executor &&
								selected!.model === (target!.settings?.model ?? null) &&
								selected!.effort ===
									(target!.settings
										? (runnerChoiceEffort(target!.settings) ?? null)
										: null),
							reason: (
								(reply?.status === "ok" ? reply.reason : undefined) ??
								reply?.scoring?.summary ??
								reply?.reason ??
								"Shadow request failed"
							).slice(0, 300),
						};
					})()
				: undefined;
		if (shadow) {
			const summary = shadow.sameOffer
				? `All routes offer the same ${shadow.choices} choices as the rules`
				: `All routes offer ${shadow.choices} choices (rules: ${shadow.liveChoices}); Clef would pick ${shadow.selected ? `${shadow.selected.executor}${shadow.selected.model ? ` on ${shadow.selected.model}` : ""}` : "nothing"} (${shadow.agrees ? "same as" : "differs from"} the live pick)`;
			this.host.log(
				"tool-choice-shadow",
				item.id,
				hostedChoices.length
					? `${summary}; hosted choices: ${hostedChoices.join(", ")}`
					: summary,
			);
		}
		const decider =
			answer.decider ?? (answer.model.includes("jev") ? "Jev" : "Clef");
		const { executor, settings } = target;
		const model =
			settings?.model ??
			this.routeMenuChoice(
				item,
				executor,
				undefined,
				this.host.policy,
				undefined,
				load,
			)?.model;
		// A peer may have opened a backoff while Clef was answering.
		if (this.host.offers.routeBackoff(item, executor, model)) return null;
		const name = `${executorName(executor, this.host.policy)}${settings ? ` on ${settings.model} at ${runnerChoiceEffort(settings) ?? "default"} effort` : ""}`;
		const likely =
			answer.selectionConfidence ??
			answer.probabilities?.[executor] ??
			answer.confidence;
		const confidence =
			likely === null ? "" : `, ${likelyPercent(likely)}% likely`;
		const reason = (
			answer.reason ||
			answer.evidence ||
			this.host.policy.tools?.[executor]?.strengths ||
			"Selected from the eligible routes"
		).slice(0, 500);
		const apiUnavailable =
			answer.routeReason?.refused.map(({ route, why }) => `${route}: ${why}`) ??
			[];
		const unavailable = [
			...live.unavailable.map(({ route, why }) => `${route}: ${why}`),
			...apiUnavailable,
		];
		const unavailableNote = unavailable.length
			? ` Unavailable routes: ${unavailable.join("; ")}`.slice(0, 700)
			: "";
		const detail = `${decider} chose ${name}${confidence}: ${reason}${unavailableNote}${loadNote(executor, offered, load, this.host.policy)}`;
		const receiptLine = `Routing model ${answer.model}, ${answer.latencyMs} ms.`;
		const pick: RunnerRoutingPick = {
			...(answer.decisionId ? { decisionId: answer.decisionId } : {}),
			executor,
			model: settings?.model ?? null,
			effort: settings ? (runnerChoiceEffort(settings) ?? null) : null,
			decider,
			reason,
		};
		const skippedHeadroom = answer.scoring?.subscriptionHeadroomSkipped ?? [];
		const belowMarginHeadroom =
			answer.scoring?.subscriptionHeadroomBelowMargin ?? [];
		if (skippedHeadroom.length || belowMarginHeadroom.length)
			recordCreditUseWithHeadroom(this.host.directory, now, {
				windows: skippedHeadroom,
				belowMargin: belowMarginHeadroom,
				costUsd:
					answer.scoring?.choices.find(
						(choice) => choice.key === answer.chosenKey,
					)?.expectedCostUsd ?? 0,
			});
		const receipt = {
			workVersion: item.version,
			...(failedAttemptId ? { afterAttemptId: failedAttemptId } : {}),
			at: new Date(now).toISOString(),
			decider,
			difficulty,
			modelRecommendation: { executor, model: answer.model },
			offered,
			selected: pick,
			reason,
			...(shadow ? { shadow } : {}),
		};
		let updated: DispatchItem | undefined;
		if (executor !== from) {
			const move = await this.moveIdle(
				item,
				executor,
				`${decider}'s pick is recorded in the routing note that follows.`,
				now,
				pick,
			);
			if ("reason" in move) {
				const assigned = eligible.find((candidate) => candidate === from);
				if (move.refused && assigned)
					return this.chooseTool(item, previous, [assigned], failedAttemptId, {
						menu,
						reason: move.reason,
					});
				if (!move.refused)
					this.host.log("tool-choice-deferred", item.id, move.reason);
				return null;
			}
			if (move.alreadyMoved) return move.item;
			updated = move.item;
			await this.host.wakeRunner(item, executor);
		}

		const note = `${detail} ${receiptLine}${refusedMove ? ` ${refusedMove.reason}` : ""}`;
		const full = `${note}\nRunner choice: ${JSON.stringify({ ...answer, ...receipt })}`;
		// Before admission there is no Attempt to preserve oversized comment text.
		const body =
			full.length <= 10_000
				? full
				: `${note}\nRunner choice: ${JSON.stringify({
						...receipt,
						routingMode: answer.routingMode,
						routeReason: answer.routeReason,
						features: answer.features,
						confidence: answer.confidence,
						selectionConfidence: answer.selectionConfidence,
					})}`;
		const last = this.host.postedChoices.get(item.id);
		const repeat = last?.note === detail && last.version === item.version;
		if (!repeat) {
			this.host.postedChoices.delete(item.id);
			this.host.postedChoices.set(item.id, {
				body,
				createdAt: receipt.at,
				note: detail,
				version: item.version,
			});
			if (this.host.postedChoices.size > 200)
				this.host.postedChoices.delete(
					this.host.postedChoices.keys().next().value!,
				);
			await this.host
				.call(["work", "comment", item.id, "--body", body])
				.catch((error) =>
					this.host.log("pick-note-failed", item.id, String(error)),
				);
		}
		this.host.log(
			"tool-choice",
			item.id,
			updated ? `${detail}; moved from ${from}` : detail,
		);
		this.host.offers.recordPick(item, executor);
		remember(pick);
		return updated ?? false;
	}

	private routingHold(item: DispatchItem): RoutingHold | undefined {
		if (!this.routingHolds) {
			try {
				this.routingHolds = new Map(
					JSON.parse(
						readFileSync(
							join(this.host.directory, "routing-holds.state"),
							"utf8",
						),
					),
				);
			} catch {
				this.routingHolds = new Map();
			}
		}
		return this.routingHolds.get(toolChoiceKey(item));
	}

	private async holdRouting(
		item: DispatchItem,
		menu: string,
		reason: string,
		refused = false,
	) {
		const previous = this.routingHold(item);
		const key = toolChoiceKey(item);
		const failures = Math.min(
			(previous?.failures ?? 0) + 1,
			ROUTING_RETRY_MINUTES.length,
		);
		const retryAt = Date.now() + ROUTING_RETRY_MINUTES[failures - 1]! * 60_000;
		const hold: RoutingHold = {
			menu,
			failures,
			retryAt,
			noted: previous?.noted ?? false,
			...((refused || isMoveRefused(previous)) && { moveRefused: true }),
		};
		const holds = this.routingHolds!;
		holds.delete(key);
		holds.set(key, hold);
		if (holds.size > 1000) {
			const oldestRetry = [...holds].find(([, entry]) => !isMoveRefused(entry));
			if (oldestRetry) holds.delete(oldestRetry[0]);
		}
		const prefix = `Routing hold for revision ${item.version}.`;
		const body = refused
			? `${prefix} ${reason} Routing will wait for a new Work revision before requesting another move.`
			: `${prefix} ${reason.slice(0, 1_500)} Routing will retry at ${new Date(retryAt).toISOString()} or sooner when the available routes change. The hold lifts when an eligible route is selected.`;
		this.host.log(
			refused ? "tool-choice-held" : "tool-choice-deferred",
			item.id,
			body,
		);
		// Record a refusal before reading or writing its Work comment.
		if (refused) this.saveRoutingHolds(item.id);
		if (!hold.noted) {
			try {
				const detail = await this.host.call<{
					workItem?: DispatchItem;
					comments?: WorkItemComment[];
				}>(["work", "get", item.id, "--input", '{"detail":"full"}']);
				if (detail.workItem?.version === item.version) {
					// The server keeps one comment per key, so dispatchers that race
					// past this read still leave a single note for the revision.
					if (
						!detail.comments?.some((comment) => comment.body.startsWith(prefix))
					)
						await this.host.call([
							"work",
							"comment",
							item.id,
							"--idempotency-key",
							`routing-hold:${item.version}`,
							"--body",
							body,
						]);
					hold.noted = true;
				}
			} catch (error) {
				this.host.log("placement-hold-note-failed", item.id, String(error));
			}
		}
		if (!refused || hold.noted) this.saveRoutingHolds(item.id);
	}

	private saveRoutingHolds(itemId: string) {
		try {
			const path = join(this.host.directory, "routing-holds.state");
			const temporary = `${path}.tmp`;
			writeFileSync(temporary, JSON.stringify([...this.routingHolds!]), {
				mode: 0o600,
			});
			renameSync(temporary, path);
		} catch (error) {
			this.host.log("placement-hold-save-failed", itemId, String(error));
		}
	}

	/**
	 * When every tool in a task's rule is unavailable, the task waits: it is
	 * not failed and not retried in a loop. Say so on the task once per
	 * revision and expected return, with the first tool due back.
	 */
	async noteAllAtLimits(item: DispatchItem) {
		const unavailable = this.toolsUnavailable(item);
		if (!unavailable) return;
		const { next } = unavailable;
		const key = `${item.id}:${item.version}:${next ? Math.floor(next.until / 600_000) : "none"}`;
		const file = join(this.host.directory, "limit-notes.state");
		if (!this.limitNotes) {
			try {
				this.limitNotes = new Set(JSON.parse(readFileSync(file, "utf8")));
			} catch {
				this.limitNotes = new Set();
			}
		}
		if (this.limitNotes.has(key)) return;
		const body = `${unavailable.text} The task waits and starts by itself when a tool is back; nothing is failed or retried meanwhile.`;
		this.host.log("all-tools-unavailable", item.id, body);
		try {
			await this.host.call(["work", "comment", item.id, "--body", body]);
		} catch (error) {
			this.host.log("limit-note-failed", item.id, String(error));
			return;
		}
		this.limitNotes.add(key);
		writeFileSync(file, JSON.stringify([...this.limitNotes].slice(-500)), {
			mode: 0o600,
		});
	}

	/** Says why the task waits when every tool its rule offers is unavailable. */
	private toolsUnavailable(item: DispatchItem) {
		const offer = this.host.offers.liveOffer();
		const now = Date.now();
		const tools = this.routingRoutes(item, this.host.policy, offer).map(
			(route) => ({
				executor: route.executor,
				until: this.host.budgets[route.executor]?.backoffUntil ?? 0,
			}),
		);
		if (
			!tools.length ||
			tools.some(
				(tool) =>
					tool.until <= now && this.host.availability[tool.executor]?.available,
			)
		)
			return;
		const next = tools
			.filter((tool) => tool.until > now)
			.sort((a, b) => a.until - b.until)[0];
		const rule = this.routingRule(item, this.host.policy);
		const text = `${offer === "all" ? "All configured tools" : `All tools for this kind of task (the “${rule.name}” routing rule)`} are unavailable right now${
			next
				? `; next back: ${executorName(next.executor, this.host.policy)} at ${backoffEta(next.until)}`
				: ""
		}.`;
		return { text, next };
	}
}
