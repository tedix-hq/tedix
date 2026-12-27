import {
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
import { runnerRequirements } from "@tedix/api-contract/utils/runner-requirements";
import { taskDifficulty } from "@tedix/api-contract/utils/runner-task-difficulty";
import { publicRoutingNote } from "@tedix/api-contract/utils/work-billing-notes";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	executorName,
	policyExecutors,
	type ExecutorAvailability,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import { agentTraits } from "./agent-traits";
import { routeOffer, t3RouteProvider } from "./lane-route-pool";
import { type Receipt } from "./lane-receipts";
import {
	assignedExecutor,
	dispatchPlan,
	keepsItsTool,
} from "./lane-dispatch-assignment";
import { failedRoutingAttempt } from "./lane-dispatch-attempts";
import type { DispatchItem, PollWorkReads } from "./lane-dispatch-projection";
import {
	likelyPercent,
	toolChoiceKey,
	loadNote,
} from "./lane-dispatch-routing";
import {
	readReadinessProjection,
	type DispatcherCall,
} from "./lane-dispatch-gateway";
import { recordCreditUseWithHeadroom } from "./allowance-credit-use";
import type { RunnerLog } from "./runner-log";
import {
	placementWorkLabels,
	type PlacementOffer,
} from "./runner-offer-routing";
import type { RunnerOffers, SharedAccountCheck } from "./runner-offers";
import type { ToolLoad } from "./lane-tool-load";
import type { ExecutorBudgets } from "./scheduler-budget";
import {
	projectRunnerExecutors,
	placementToolsUnavailable,
	type ProjectRunnerHost,
} from "./runner-placement-filters";
import { isMoveRefused, RoutingHolds } from "./runner-placement-holds";
import { routeForSavedPick, routeMenuChoice } from "./runner-placement-routes";
import {
	buildPlacementOffer,
	comparePlacementOffers,
	selectPlacementCandidate,
} from "./runner-placement-scoring";
const REFUSED_MOVE = /\bNOT_READY\b|not startable|\bCONFLICT\b/i;

type PlacementHost = ProjectRunnerHost & {
	policy: RoutingPolicy;
	offers: Pick<
		RunnerOffers,
		| "liveOffer"
		| "route"
		| "toolLoad"
		| "reviewExcludedLane"
		| "routeBackoff"
		| "recordPick"
		| "sharedAccountCheck"
	>;
	directory: string;
	hasToolCapacity: (
		executor: LocalExecutor,
		load: Record<LocalExecutor, ToolLoad>,
		now: number,
	) => boolean;
	budgets: ExecutorBudgets;
	call: DispatcherCall;
	log: RunnerLog["log"];
	wakeRunner: (item: DispatchItem, executor: LocalExecutor) => Promise<void>;
	postedChoices: Map<
		string,
		Pick<WorkItemComment, "body" | "createdAt"> & {
			note?: string;
			version?: number;
		}
	>;
	availability: Record<LocalExecutor, ExecutorAvailability>;
	/** Whether a running runner would start this Work on that executor. */
	serves: (item: DispatchItem, executor: LocalExecutor) => boolean;
};

export class RunnerToolChoice {
	private readonly routingHolds: RoutingHolds;

	constructor(private readonly host: PlacementHost) {
		this.routingHolds = new RoutingHolds(host);
	}

	/** Work revisions whose tool was already decided by Clef or the rules. */
	private toolChoices?: Map<string, unknown>;

	private readonly pendingMoves = new Set<string>();

	/** Work revisions already told that every tool for them is unavailable. */
	private limitNotes?: Set<string>;

	canChooseSettings(item: DispatchItem, policy: RoutingPolicy) {
		return (
			!laneDispatchModelRequirement(item.metadata?.laneDispatch) &&
			!policy.workModels?.some((pin) => pin.workItemId === item.id)
		);
	}

	routeWithPick(
		item: DispatchItem,
		policy: RoutingPolicy,
		previous?: Receipt,
		failedAttemptId = failedRoutingAttempt(previous),
		sharedAccountCheck?: SharedAccountCheck,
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
		const route = routeForSavedPick(
			this.host.offers,
			item,
			policy,
			pick,
			sharedAccountCheck,
		);
		return route ? { route, pick } : {};
	}

	/** Why Work cannot start now, or, when it can, why it cannot change tools. */
	private async readinessBlock(
		item: DispatchItem,
		reads?: PollWorkReads,
	): Promise<{ blocker?: string; moveWait?: string }> {
		const readiness = reads
			? await reads.readiness(item)
			: (await readReadinessProjection(this.host.call, [item.id])).find(
					({ workItem }) =>
						workItem.id === item.id && workItem.version === item.version,
				)?.readiness;
		if (!readiness)
			return {
				blocker: "Work changed or was missing during the readiness check",
			};
		if (readiness.ready !== true)
			return {
				blocker:
					readiness.reassignmentWait ??
					readiness.reasons?.[0]?.detail ??
					"Work is not ready for reassignment",
			};
		return { moveWait: readiness.reassignmentWait };
	}

	async moveIdle(
		item: DispatchItem,
		executor: LocalExecutor,
		detail: string,
		now: number,
		pick?: RunnerRoutingPick,
		/** The caller has just read that the Work is ready and may move. */
		justRead = false,
	): Promise<
		| { item: DispatchItem; alreadyMoved?: true }
		| { reason: string; refused?: true }
	> {
		const key = toolChoiceKey(item);
		if (isMoveRefused(this.routingHolds.get(item)))
			return { reason: "Reassignment was refused for this Work revision" };
		if (this.pendingMoves.has(key))
			return {
				reason: "Reassignment is already pending for this Work revision",
			};
		this.pendingMoves.add(key);
		try {
			// The server checks readiness, open requests and live leases again in
			// the move itself, so a fresh read needs no second one: on 27 Dec 2026
			// that read added 5 s to a hand-over.
			if (!justRead) {
				const { blocker, moveWait } = await this.readinessBlock(item);
				const reason = blocker ?? moveWait;
				if (reason) return { reason };
			}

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
				await this.routingHolds.record(item, "", reason, true);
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
		{
			reads,
			refusedMove,
		}: {
			reads?: PollWorkReads;
			refusedMove?: { menu: string; reason: string };
		} = {},
	): Promise<DispatchItem | false | null> {
		if (
			item.dispatchState === "held" ||
			dispatchPlan(item).data?.state === "held"
		)
			return null;
		const from = String(assignedExecutor(item));
		if (!this.canChooseSettings(item, this.host.policy)) return false;
		const served = projectRunnerExecutors(item, this.host);
		if (served) eligible = eligible.filter((executor) => served.has(executor));
		eligible = eligible.filter((executor) => this.host.serves(item, executor));
		const hold = this.routingHolds.get(item);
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
		const sharedAccountCheck = this.host.offers.sharedAccountCheck(item);
		const saved = this.routeWithPick(
			item,
			this.host.policy,
			previous,
			failedAttemptId,
			sharedAccountCheck,
		);
		if (saved.route && eligible.includes(saved.route.executor)) return false;
		const remember = (pick: RunnerRoutingPick) => {
			this.toolChoices!.set(key, pick);
			writeFileSync(file, JSON.stringify([...this.toolChoices!].slice(-1000)), {
				mode: 0o600,
			});
		};
		const labels = placementWorkLabels(item);
		const difficulty = taskDifficulty(labels);
		const now = Date.now();
		const load = this.host.offers.toolLoad(now);
		const buildOffer = (offer: PlacementOffer, task = item) =>
			buildPlacementOffer({
				item: task,
				policy: this.host.policy,
				offer,
				eligible,
				difficulty,
				now,
				load,
				budgets: this.host.budgets,
				offers: this.host.offers,
				sharedAccountCheck,
				hasToolCapacity: this.host.hasToolCapacity,
			});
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
			const requirements = runnerRequirements(item);
			const nativeRequirement = requirements?.includes("computer-use")
				? ` Requires native computer-use${requirements.includes("demo-desktop") ? " and a prepared demo-desktop environment" : ""}.`
				: "";
			// Preview other tools only to explain a lock. Never send these choices
			// to the picker or relax the real task’s assignment.
			let restriction = "";
			if (keepsItsTool(item)) {
				const name = executorName(from, this.host.policy);
				restriction = `Only ${name} can take this task. Automatic switching is off. `;
				if (item.metadata?.onlyExecutor === true && !refusedMove) {
					const preview = buildOffer(this.host.offers.liveOffer(), {
						...item,
						metadata: { ...item.metadata, onlyExecutor: false },
					});
					const alternatives = [
						...new Set(
							preview.candidates
								.filter((choice) => choice.executor !== from)
								.map((choice) =>
									executorName(choice.executor, this.host.policy),
								),
						),
					];
					restriction += alternatives.length
						? `Other options if the owner allows switching: ${alternatives.join(", ")}. Access is checked again before starting. `
						: "No other option passed the current checks. ";
				}
			}
			const reason =
				restriction +
				((!refusedMove && this.toolsUnavailable(item)?.text) ||
					(live.paceHolds.length &&
						`Waiting for available usage. ${live.paceHolds.join(". ")}. Tedix will check again automatically.`) ||
					(item.workKind === "browser"
						? "No browser-capable route with eligible model settings and available capacity was offered."
						: "No route with eligible model settings and available capacity was offered.")) +
				nativeRequirement;
			await this.routingHolds.record(
				item,
				menu,
				refusedMove ? `${refusedMove.reason} ${reason}` : reason,
			);
			return null;
		}
		// A routing decision is recorded by the server even if admission would
		// refuse it. Use this pass's readiness before asking for a new pick.
		const { blocker, moveWait } = await this.readinessBlock(item, reads);
		if (blocker) {
			this.host.log("tool-choice-deferred", item.id, blocker);
			return null;
		}
		// An open request stops a move, not a start: ready Work still gets a
		// model on the tool it already has.
		if (moveWait && eligible.some((executor) => executor !== from)) {
			this.host.log("tool-choice-deferred", item.id, moveWait);
			const assigned = eligible.find((executor) => executor === from);
			return assigned
				? this.chooseTool(item, previous, [assigned], failedAttemptId, {
						reads,
						refusedMove,
					})
				: null;
		}
		const ask = async ({ tools = live.tools, shadow = false } = {}) => {
			try {
				return await this.host.call<ChooseWorkToolResult>([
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
						riskLevel: labels.risk,
						priority: item.priority,
						size: labels.size,
						allowancePacing: true,
						tags: labels.tags.slice(0, 20),
						tools,
						...(shadow ? { shadow: true } : {}),
					}),
				]);
			} catch (error) {
				this.host.log(
					"tool-choice",
					item.id,
					`${shadow ? "Shadow " : ""}Clef request failed: ${String(error).slice(0, 120)}`,
				);
				return undefined;
			}
		};
		const { answer, target, selectedCandidates } =
			await selectPlacementCandidate(
				live,
				this.host.offers.reviewExcludedLane(item),
				ask,
				() =>
					this.host.log(
						"tool-choice",
						item.id,
						"Clef picked outside the offered menu; asking again with the same menu",
					),
			);
		if (!target || !answer) {
			const reason = [
				refusedMove
					? `${refusedMove.reason} Clef returned no eligible route for the assigned executor.`
					: "Clef returned no eligible route.",
				answer?.reason ?? answer?.scoring?.summary,
			]
				.filter(Boolean)
				.join(" ");
			await this.routingHolds.record(item, menu, reason);
			return null;
		}
		const offered = [
			...new Set(selectedCandidates.map(({ executor }) => executor)),
		];
		// A measurement only: it runs beside the move and never delays it.
		const comparing =
			!refusedMove && routeOffer(this.host.policy) === "shadow"
				? comparePlacementOffers(
						buildOffer("all"),
						selectedCandidates,
						target,
						ask,
					)
				: undefined;
		comparing?.catch(() => {});
		const decider =
			answer.decider ?? (answer.model.includes("jev") ? "Jev" : "Clef");
		const { executor, settings } = target;
		const model =
			settings?.model ??
			routeMenuChoice(
				this.host.offers,
				item,
				executor,
				undefined,
				this.host.policy,
				{ load, sharedAccountCheck },
			)?.model;
		// A peer may have taken the last slot or opened a backoff during scoring.
		if (this.host.offers.sharedAccountCheck(item)(executor, model)) return null;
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
			reason: "Selected from the eligible routes",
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
		let updated: DispatchItem | undefined;
		if (executor !== from) {
			const move = await this.moveIdle(
				item,
				executor,
				`${decider}'s pick is recorded in the routing note that follows.`,
				now,
				pick,
				// A pass shares one read across its items, which can be older.
				!reads,
			);
			if ("reason" in move) {
				const assigned = eligible.find((candidate) => candidate === from);
				if (move.refused && assigned)
					return this.chooseTool(item, previous, [assigned], failedAttemptId, {
						refusedMove: { menu, reason: move.reason },
					});
				if (!move.refused)
					this.host.log("tool-choice-deferred", item.id, move.reason);
				return null;
			}
			if (move.alreadyMoved) return move.item;
			updated = move.item;
			await this.host.wakeRunner(item, executor);
		}

		const comparison = await comparing;
		if (comparison) {
			const { hostedChoices, summary } = comparison;
			this.host.log(
				"tool-choice-shadow",
				item.id,
				hostedChoices.length
					? `${summary}; hosted choices: ${hostedChoices.join(", ")}`
					: summary,
			);
		}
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
			...(comparison ? { shadow: comparison.shadow } : {}),
		};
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
				.call([
					"work",
					"comment",
					item.id,
					"--body",
					// The comment is read back after a restart, so it keeps the
					// receipt without its prices, balances and explanation.
					publicRoutingNote(body) ?? `${decider} chose ${name}.`,
				])
				.catch((error) =>
					this.host.log("pick-note-failed", item.id, String(error)),
				);
		}
		this.host.log(
			"tool-choice",
			item.id,
			updated ? `${detail}; moved from ${from}` : detail,
		);
		this.host.offers.recordPick(
			item,
			executor,
			model && agentTraits(executor).hostedMultiProvider
				? t3RouteProvider(model)
				: undefined,
			settings?.difficulty,
		);
		remember(pick);
		return updated ?? false;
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

	private toolsUnavailable(item: DispatchItem) {
		return placementToolsUnavailable(
			item,
			this.host.policy,
			this.host.offers.liveOffer(),
			Date.now(),
			this.host.budgets,
			this.host.availability,
		);
	}
}
