import { agentTraits } from "./agent-traits";
import { resolveAttemptPricing } from "@tedix/api-contract/schemas/runner-policy";
import {
	type RouteIdentity,
	routeIdentity,
	routeModelName,
	t3ProviderKey,
} from "@tedix/api-contract/utils/routing-route";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { join } from "node:path";
import {
	resumeThenFresh,
	isProviderAuthFailure,
	LocalExecutorCapacityError,
} from "./lane-routing";
import { laneAgentExecutable } from "./lane-agent";
import { AgentUnavailable } from "./agent-unavailable";
import { unavailableBackoff } from "./scheduler-backoff";
import { T3Unavailable } from "./integrations/t3-code/t3-connection-types";
import { t3Silence } from "./integrations/t3-code/t3-silence";
import { isDevinSessionBusy } from "./devin-lane-thread";
import { RUN_HEARTBEAT_FILE } from "./supervise-runner-process";
import type { LaneObservation } from "./lane-telemetry";
import { WorkAttemptRunnerSampleSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { CliReadError } from "./hooks/cli-json-read";
import {
	recordDispatcherAdmission,
	recordDispatcherReliability,
} from "./dispatcher-health-record";
import {
	RestartResumeFallback,
	RestartSessionLost,
} from "./lane-receipt-schema";
import { receiptCostMicros } from "./lane-receipts";
import { retainsInterruptedWork } from "./lane-retry-state";
import { leaseWritesStopped } from "./runner-leases";
import {
	RunnerAdmission,
	WorkRevisedDuringPreparationError,
	RunnerStoppingError,
} from "./runner-admission";
import { hasLiveAdmissionLease } from "./runner-admission-guards";
import type { runAgentLaunchHost } from "./runner-run-hosts";
import type { PreparedRunState } from "./runner-run";
import { ModelPinMismatchError } from "./run-model-pin";
import type { PrepareRunCheckoutResult } from "./run-checkout";

/**
 * Prepares or resumes the agent thread, verifies its session identity,
 * admits the Attempt and starts its lease watch. Undefined when the run ends
 * before its first turn.
 */
export async function launchRunAgent(
	runner: ReturnType<typeof runAgentLaunchHost>,
	laneState: PreparedRunState,
	input: PrepareRunCheckoutResult,
) {
	const {
		adopt,
		adopted,
		adoptedExpiry,
		candidate,
		checkoutName,
		definition,
		executor,
		executorTraits,
		heldThread,
		hosted,
		item,
		path,
		pendingTurnEnd,
		pinnedModel,
		policy,
		prepareThread,
		previousLane,
		previousSession,
		receipt,
		rejoined,
		repo,
		required,
		retainedRepo,
		rules,
		savedResult,
		selectedProvider,
		selection,
	} = input;
	const preparing = Date.now();
	const fresh = () => prepareThread();
	const devinTurnEndOnly = Boolean(
		pendingTurnEnd && executorTraits.skipsResumeOnPendingTurnEnd,
	);
	if (
		adopted?.acpSessionId &&
		adopted.acpSessionId !== previousSession &&
		!devinTurnEndOnly
	)
		throw new RestartResumeFallback(
			"the ACP provider session was replaced after admission and cannot be resumed under its original identity",
		);
	if (laneState.restoringSession) {
		// Persist before opening the adapter so another restart cannot
		// repeatedly try a session that the provider no longer has.
		receipt.sessionRecovery = "attempted";
		runner.save(path, receipt);
		if (
			!previousSession ||
			definition ||
			devinTurnEndOnly ||
			(!hosted && !laneAgentExecutable(executor))
		)
			throw new RestartResumeFallback(
				"the adapter cannot resume the admitted session",
			);
	}
	let thread = devinTurnEndOnly
		? {
				thread: {
					id: previousSession ?? "",
					cliVersion: "",
					path: undefined as string | undefined,
				},
				openSession: undefined,
				model: adopted?.model ?? selection.model ?? "",
				modelProvider:
					typeof adopted?.routing?.modelProvider === "string"
						? adopted.routing.modelProvider
						: (executorTraits.provider ?? executor),
				agent: undefined,
			}
		: await (
				adopted
					? prepareThread(previousSession)
							.catch(async (error: unknown) => {
								// Devin can hold its session lock a moment after the
								// stopped process exits.
								if (
									!executorTraits.retriesBusySessionLock ||
									!isDevinSessionBusy(error)
								)
									throw error;
								await new Promise((done) => setTimeout(done, 5000));
								return prepareThread(previousSession);
							})
							.catch((error: unknown) => {
								const reason = `session ${adopted.session} could not be resumed (${String(error).slice(0, 300)})`;
								// A session another process still holds may still be
								// writing to the checkout.
								throw isDevinSessionBusy(error)
									? new RestartResumeFallback(reason)
									: new RestartSessionLost(reason);
							})
					: Promise.resolve().then(() => {
							// A new task would only join the silent ones.
							if (hosted && t3Silence.outage())
								throw new T3Unavailable(
									"The thread host is not responding: its running turns are all silent",
								);
							// A fresh session would start beside the turn that still works.
							if (rejoined) return prepareThread(previousSession);
							return previousSession
								? resumeThenFresh(async () => {
										try {
											return await prepareThread(previousSession);
										} catch (error) {
											if (error instanceof ModelPinMismatchError) {
												laneState.sessionRecovery = `Retained ${executor} session ${previousSession} does not run the pinned model ${pinnedModel}; started a fresh session before admission.`;
												return fresh();
											}
											// A held t3 thread never ran a turn, so one
											// that can no longer be reused costs nothing to replace.
											if (executorTraits.reusesUnstartedSession) {
												laneState.sessionRecovery = `Retained ${executor} thread ${previousSession} could not be reused (${String(error).slice(0, 200)}); allocated a fresh thread before admission.`;
												return fresh();
											}
											if (
												!executorTraits.retriesBusySessionLock ||
												!isDevinSessionBusy(error)
											)
												throw error;
											laneState.sessionRecovery = `Devin session ${previousSession} is held by another process. Started a fresh session before admission; no Attempt retry was consumed and the other process was left running.`;
											return fresh();
										}
									}, fresh)
								: fresh();
						})
			).catch((error) => {
				if (!adopted && selection.tiered && selectedProvider) {
					// A session that came up on another model than its route
					// asked for will do so again: the next pass takes another
					// route instead of opening one more session to refuse.
					const refused = runner.recordLimit(
						executor,
						String(error),
						isProviderAuthFailure(String(error))
							? "auth"
							: error instanceof ModelPinMismatchError
								? "preparation"
								: undefined,
						selectedProvider,
					);
					if (refused) throw new LocalExecutorCapacityError(String(error));
				}
				if (
					!adopted &&
					!executorTraits.perProviderBackoff &&
					!(error instanceof ModelPinMismatchError) &&
					// Still unavailable after the retries: the Work waits, but
					// the agent is not marked broken for every other task.
					!(error instanceof AgentUnavailable)
				) {
					runner.recordLimit(executor, String(error), "preparation");
					runner.ownToolUnavailableSince ??= Date.now();
				}
				if (!adopted && error instanceof AgentUnavailable) {
					// Every run preparing against the same outage fails here; the
					// lane logs one wait for it and none of the Work is skipped.
					const next = unavailableBackoff(runner.budgets[executor]);
					laneState.agentUnavailableUntil = next.backoffUntil;
					if (next !== runner.budgets[executor]) {
						runner.budgets[executor] = next;
						runner.saveBudgets();
						runner.log(
							"executor-backoff",
							item.id,
							`${executor} unavailable (${error.message.slice(0, 300)}); pausing this lane until ${new Date(next.backoffUntil!).toISOString()}`,
						);
					}
				}
				throw error;
			});
	receipt.routing!.model = thread.model;
	receipt.routing!.modelProvider = thread.modelProvider;
	if (hosted) {
		const providerKey = t3ProviderKey(thread.modelProvider, thread.model);
		receipt.routing!.providerKey = providerKey;
		receipt.routing!.route = routeIdentity(
			{
				tool: executor,
				model: `${thread.modelProvider}/${thread.model}`,
				provider: providerKey,
			},
			effectiveProviders(runner.organizationPolicy?.policy),
		);
	} else {
		// A direct harness that serves many providers ("azure/gpt-6.2")
		// keeps each provider's record apart, as the T3 runner does.
		if (executorTraits.providerFromModelPrefix && thread.modelProvider)
			receipt.routing!.providerKey = thread.modelProvider;
		receipt.routing!.route = {
			harness: executor,
			provider: thread.modelProvider,
			model: routeModelName(thread.model),
		} satisfies RouteIdentity;
	}
	if (!adopted)
		runner.offers.recordPick(item, executor, selectedProvider, selection.tier);
	if (!adopted && previousSession && previousSession !== heldThread)
		receipt.inheritedProviderSession = thread.thread.id === previousSession;
	receipt.pricing ??= resolveAttemptPricing(
		policy,
		executor,
		thread.modelProvider,
		thread.model,
	);
	const hostedClaude = Boolean(
		hosted && thread.modelProvider === "claudeAgent",
	);
	const subscriptionLedger = hostedClaude
		? agentTraits("claude-code").subscriptionUsageLedger
		: executorTraits.subscriptionUsageLedger;
	const readQuota = async (refresh = false, accountWide = false) => {
		try {
			if (hosted) {
				const host = await runner.deps.t3Probe();
				const provider = host.providers.find(
					(provider) => provider.id === thread.modelProvider,
				);
				const model = accountWide ? "" : thread.model;
				return refresh && provider?.refreshQuota
					? await provider.refreshQuota(model)
					: provider?.quota?.(model);
			}
			return (
				await runner.deps.readBudgets(
					policy,
					runner.ownerEnv,
					[executor],
					executorTraits.planLimits?.probe ? undefined : runner.deps.t3Probe,
					refresh,
				)
			)[executor];
		} catch {
			// The estimate is optional when the native usage reading is unavailable.
			return undefined;
		}
	};
	laneState.nativeAgent = thread.agent;
	runner.ownToolUnavailableSince = undefined;
	if (runner.budgets[executor]?.backoffKind === "preparation") {
		delete runner.budgets[executor]!.backoffUntil;
		delete runner.budgets[executor]!.backoffKind;
		delete runner.budgets[executor]!.consecutiveLimits;
		runner.saveBudgets();
	}
	if (laneState.sessionRecovery)
		runner.log("session-busy", item.id, laneState.sessionRecovery);
	let resumed = thread.thread.id === previousSession;
	if (adopted && !resumed)
		throw new RestartSessionLost(
			`session ${adopted.session} was replaced by ${executor}:${thread.thread.id}`,
		);
	const resumingInterrupted =
		resumed &&
		!executorTraits.skipsInterruptedWorkResume &&
		previousLane?.version === item.version &&
		retainsInterruptedWork(previousLane);
	if (resumingInterrupted)
		receipt.retainedAttemptId =
			previousLane.attemptId ?? previousLane.retainedAttemptId;
	if (previousSession && !resumed && !laneState.sessionRecovery)
		runner.log(
			"session-replaced",
			item.id,
			`Retained ${executor} session ${previousSession} is gone; started a fresh session before admission`,
		);
	// A session keeps the version it was admitted with. The runner updates
	// itself about every hour; the same session goes on under a newer CLI.
	const admittedVersion =
		typeof adopt?.metadata?.harnessVersion === "string"
			? adopt.metadata.harnessVersion
			: undefined;
	const registerSession = () =>
		runner.registerSession({
			executor,
			thread,
			receipt,
			path,
			adopted,
			admittedVersion,
			resumed,
			previousSession,
			heldThread,
		});
	const identity = devinTurnEndOnly
		? { principalKey: adopted!.executorKey! }
		: await registerSession().catch(async (error: unknown) => {
				// The child CLI can report this refusal as a diagnostic on stderr.
				if (
					!executorTraits.retriesImmutableSessionConflict ||
					!(error instanceof CliReadError) ||
					(error.code !== "immutable_session_conflict" &&
						!error.message.includes("A session key is immutable:"))
				)
					throw error;
				if (rejoined) throw error;
				if (adopted)
					throw new RestartSessionLost(
						`${executor}'s model${admittedVersion ? "" : " or CLI version"} is not the one the session was admitted with`,
					);
				if (runner.stopping) throw new RunnerStoppingError();
				// The permission policy and Work bridge both bind to the native ID.
				// Allocate a new native session without changing the old identity.
				const replacement = await fresh();
				if (replacement.thread.id === thread.thread.id) throw error;
				laneState.sessionRecovery = `${executor} session ${thread.thread.id} was registered with a different CLI version or model. Started a fresh session before admission in the ${retainedRepo ? "earlier" : "new"} checkout ${repo}.`;
				runner.log("session-replaced", item.id, laneState.sessionRecovery);
				thread = replacement;
				resumed = false;
				return registerSession();
			});
	if (!receipt.session || typeof identity.principalKey !== "string")
		throw new Error("No verified executor principal");
	receipt.executorKey = identity.principalKey;
	const agentIdentity = {
		session: receipt.session,
		principal: identity.principalKey,
	};
	// No Attempt and no turn before the checkout can run its checks: a new run
	// waits for the install in `startAttempt`, beside its last reads.
	const sessionReady = Date.now();
	if (adopted) await laneState.dependencies;
	const dependencies = adopted
		? undefined
		: laneState.dependencies?.then(() =>
				runner.log(
					"session-prepared",
					item.id,
					`Session registered in ${((sessionReady - preparing) / 1000).toFixed(1)} s; dependencies ready ${((Date.now() - sessionReady) / 1000).toFixed(1)} s later`,
				),
			);
	if (adopted && receipt.executorKey !== adopted.executorKey)
		throw new RestartResumeFallback(
			`its session now verifies as ${receipt.executorKey}, not ${adopted.executorKey}`,
		);
	let started: Awaited<ReturnType<RunnerAdmission["startAttempt"]>>;
	let leaseExpiry: number;
	if (adopted) {
		// Already admitted: the adopted Attempt keeps its fence and lease.
		runner.finishPreparation(candidate.id);
		if (laneState.restoringSession) {
			leaseExpiry = Date.parse(
				(await runner.leases.renewRun(receipt)).expiresAt,
			);
			if (!(leaseExpiry > Date.now()))
				throw new RestartResumeFallback(
					"the restored session has no live lease",
				);
			laneState.restoringSession = false;
			runner.log("session-restored", item.id, receipt.session);
			if (savedResult) return;
		} else {
			leaseExpiry = adoptedExpiry!;
			// Preparing the session can outlast the lease read before it
			// (5 minutes) while the kept lease went on renewing. Ask again
			// instead of trusting the old horizon; a refused renewal means the
			// lease really ended and the Work is admitted again.
			if (!(leaseExpiry > Date.now())) {
				leaseExpiry = await runner.leases
					.renewRun(receipt)
					.then(({ expiresAt }) => Date.parse(expiresAt))
					.catch((error: unknown) => {
						if (receipt.leaseRejected)
							throw new RestartResumeFallback(
								"its Attempt lease ended while the session was prepared",
							);
						throw error;
					});
			}
		}
	} else {
		started = await runner.admission.startAttempt({
			item,
			candidate,
			receipt,
			path,
			required,
			executor,
			checkoutName,
			thread,
			rules,
			dependencies,
			onHold: () => {
				laneState.preflightPaused = true;
			},
			onSent: () => {
				laneState.admissionSent = true;
			},
		});
		if (laneState.preflightPaused) return;
		if (typeof started?.attempt?.id !== "string")
			throw new Error("Admission returned no Attempt");
		laneState.admitted = true;
		receipt.admissionState = "admitted";
		receipt.attemptId = started.attempt.id;
		delete receipt.limits;
		receipt.limitState = {
			startedAt: started.attempt.startedAt
				? Date.parse(started.attempt.startedAt)
				: Date.now(),
			turns: 0,
			tokens: 0,
		};
		delete receipt.retainedAttemptId;
		// The turn that held the checkout belongs to this Attempt now.
		if (rejoined) delete receipt.liveCheckouts;
		receipt.phase = "admitted";
		recordDispatcherAdmission(
			runner.directory,
			started.attempt.startedAt ?? new Date().toISOString(),
			{ attemptId: started.attempt.id, workItemId: item.id },
		);
		runner.save(path, receipt);
		runner.finishPreparation(candidate.id);
		if (started.workItem.version !== item.version)
			throw new WorkRevisedDuringPreparationError(
				item.version,
				started.workItem.version,
			);
		leaseExpiry = Date.parse(started.attempt.expiresAt);
	}
	if (!hasLiveAdmissionLease(leaseExpiry, Date.now())) {
		if (adopted)
			throw new RestartResumeFallback("its Attempt lease is no longer live");
		throw new Error("Admission returned no live lease");
	}
	if (leaseWritesStopped(receipt)) return;
	const stopExpiredChild = (missing = false) => {
		if (leaseWritesStopped(receipt) || receipt.phase === "settled") return;
		laneState.lease?.stop(!missing);
		laneState.stepLog?.stop();
		if (laneState.stepTimer) clearInterval(laneState.stepTimer);
		if (missing) {
			runner.leases.missingSession(receipt);
			receipt.interrupted = true;
		} else runner.leases.rejectLease(receipt);
		if (laneState.childFinished) return;
		if (laneState.nativeAgent)
			void laneState.nativeAgent.interrupt().catch(() => {});
		if (laneState.acp.session) {
			void laneState.acp.session.cancel();
			return;
		}
		if (!receipt.pid) return;
		const recordStop = () =>
			recordDispatcherReliability(runner.directory, {
				id: receipt.attemptId!,
				runner: receipt.session!.split(":")[0]!,
				kind: "supervisor_kill",
				at: new Date().toISOString(),
				workItemId: receipt.itemId,
			});
		try {
			process.kill(-receipt.pid, "SIGTERM");
			recordStop();
		} catch {}
		const pid = receipt.pid;
		laneState.killTimer = setTimeout(() => {
			try {
				process.kill(-pid, "SIGKILL");
				recordStop();
			} catch {}
		}, 5000);
	};
	laneState.adoptedLease?.();
	laneState.adoptedLease = undefined;
	const activeLeaseReceipt = runner.leases.leaseIdentity(receipt);
	const sampleRunner = ({
		model,
		usage,
	}: Pick<LaneObservation, "model" | "usage">) => {
		const now = Date.now();
		const sample = WorkAttemptRunnerSampleSchema.safeParse({
			modelId: model ?? receipt.runnerSample?.modelId ?? null,
			usage: usage ?? receipt.runnerSample?.usage ?? null,
			wallTimeMs: Math.max(0, now - (receipt.limitState?.startedAt ?? now)),
		});
		if (!sample.success) return;
		receipt.runnerSample = sample.data;
		laneState.lease?.update({ runnerSample: sample.data });
	};
	const syncLeaseCost = () => {
		const costMicros = receiptCostMicros(receipt);
		if (costMicros === undefined) delete activeLeaseReceipt.costMicros;
		else activeLeaseReceipt.costMicros = costMicros;
	};
	const checkpointCommits = () => {
		if (laneState.childFinished || laneState.recordingCommits) return;
		laneState.recordingCommits = runner
			.recordUnpushedCommits(receipt)
			.finally(() => {
				laneState.recordingCommits = undefined;
			});
	};
	laneState.leaseExpiry = leaseExpiry;
	laneState.lease = runner.watchLease(
		{
			receipt: activeLeaseReceipt,
			expiry: leaseExpiry,
			heartbeatPath: join(runner.directory, RUN_HEARTBEAT_FILE),
		},
		(event) => {
			if (event.kind === "lost") laneState.leaseExpiry = 0;
			else if (event.kind !== "log") laneState.leaseExpiry = event.expiry;
			if (event.kind === "lost") stopExpiredChild(event.missingSession);
			else if (event.kind === "log") {
				runner.log(event.event, item.id, event.detail);
			} else if (event.kind === "confirmed") {
				runner.log(
					"lease-confirmed",
					item.id,
					`Lease live until ${new Date(event.expiry).toISOString()}`,
				);
			} else checkpointCommits();
		},
	);
	const resumedTediTurn = executorTraits.remoteTurn
		? adopted?.tediTurn
		: undefined;
	return {
		...input,
		readQuota,
		resumed,
		resumedTediTurn,
		resumingInterrupted,
		stopExpiredChild,
		thread,
		agentIdentity,
		hostedClaude,
		checkpointCommits,
		sampleRunner,
		started,
		subscriptionLedger,
		syncLeaseCost,
	};
}

export type LaunchRunAgentResult = NonNullable<
	Awaited<ReturnType<typeof launchRunAgent>>
>;
