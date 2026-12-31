import { admittedLaneFence } from "./lane-result-proof";
import { agentTraits } from "./agent-traits";
import {
	configuredExecutor,
	laneLimitsSchema,
} from "@tedix/api-contract/schemas/runner-routing";
import { RouteReasonSchema } from "@tedix/api-contract/schemas/work-tool-choice";
import { ResolvedRoutingModeSchema } from "@tedix/api-contract/schemas/routing-mode";
import { ConfiguredLocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
import { type WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import {
	offeredRouteIdentity,
	t3ProviderKey,
} from "@tedix/api-contract/utils/routing-route";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { LaneResultSchema } from "./lane-result-schema";
import { existsSync } from "node:fs";
import {
	policyExecutors,
	LocalExecutorPreflightError,
	type LocalExecutor,
} from "./lane-routing";
import { describePace } from "./scheduler-pacing";
import {
	missingSharedAccountOrganization,
	sharedAccountSlot,
} from "./scheduler-shared-accounts";
import { hostedAgentAdapters } from "./t3";
import { hasUsageLimits } from "./lane-limits";
import { isMissingAgentSession } from "./lease-renewer";
import {
	notBeforeRetryAt,
	isSharedDeferral,
	ownerRenewalNote,
} from "./lane-deferrals";
import { laneDeferralAt, RestartResumeFallback } from "./lane-receipt-schema";
import { attemptEnded, receiptSessionExecutor } from "./lane-retry-state";
import {
	requiredRepository,
	assignedExecutor,
	keepsItsTool,
} from "./lane-dispatch-assignment";
import {
	attemptEnvironmentFailure,
	failedRoute,
	failedRoutingAttempt,
	leaseMayBeLive,
	cancelledWithoutVerdict,
} from "./lane-dispatch-attempts";
import type { QueueReadiness, DispatchItem } from "./lane-dispatch-projection";
import { runnerChoice } from "./lane-dispatch-routing";
import { dispatchSkip } from "./lane-dispatch-skips";
import { requestedRun } from "./lane-dispatch-calls";
import { RunnerIdentityApprovalError } from "./runner-identity-approval-error";
import { routeAdoptedSession } from "./run-adopted-route";
import { collectsPendingTurn, rejoinsLiveTurn } from "./runner-live-checkouts";
import { resolveCredentialRoute } from "./run-credential-route";
import { checkRouteModelPin } from "./run-model-pin";
import type { runProviderRouteHost } from "./runner-run-hosts";
import type { PreparedRunInput, PreparedRunState } from "./runner-run";

/**
 * Reads the Work and its admission history, then chooses the run's executor
 * and route: own-key, gateway and tiered provider routes, model pins and the
 * routing receipt. Undefined when the run ends before its checkout.
 */
export async function selectProviderRoute(
	runner: ReturnType<typeof runProviderRouteHost>,
	laneState: PreparedRunState,
	input: PreparedRunInput,
) {
	const {
		adopt,
		adopted,
		candidate,
		interrupted,
		path,
		previous,
		reads,
		receipt,
		reservation,
	} = input;
	let adoptedExpiry: number | undefined;
	if (adopted) {
		runner.leases.stopBridge(adopt!.id);
		if (adopted.leaseRejected) {
			receipt.leaseRejected = true;
			return;
		}
		runner.save(path, receipt);
		if (receipt.sessionRecovery !== "pending") {
			try {
				const renewed = await runner.leases.renewRun(receipt);
				const renewedExpiry = Date.parse(renewed.expiresAt);
				adoptedExpiry = Number.isFinite(renewedExpiry)
					? renewedExpiry
					: Date.parse(adopt!.expiresAt ?? "");
				laneState.adoptedLease = runner.leases.keepLease(receipt);
			} catch (error) {
				if (!isMissingAgentSession(error) || receipt.leaseRejected) throw error;
			}
		}
		laneState.restoringSession = receipt.sessionRecovery === "pending";
		if (!existsSync(adopted.repo!))
			throw new RestartResumeFallback(`its checkout ${adopted.repo} is gone`);
	}
	// Read beside the item: one after another these took 6 s of a hand-over on
	// 27 Dec 2026. Each is awaited, and its failure raised, where it is used.
	const historyRead = runner.proof.admissionHistory(
		candidate.id,
		undefined,
		undefined,
		reads?.attempts,
	);
	historyRead.catch(() => {});
	const readinessRead =
		adopted || reads
			? undefined
			: runner.call<QueueReadiness>(["work", "readiness", candidate.id]);
	readinessRead?.catch(() => {});
	const detail = await runner.call<{
		workItem: DispatchItem;
		comments: WorkItemComment[];
	}>([
		"work",
		"get",
		candidate.id,
		"--input",
		'{"detail":"full","view":"comments"}',
	]);
	const item = detail.workItem;
	if (item?.id !== candidate.id)
		throw new Error("Work read did not return the selected item");
	const contractVersion = item.acceptanceContract?.version;
	if (
		typeof contractVersion !== "number" ||
		!Number.isSafeInteger(contractVersion) ||
		contractVersion < 1
	)
		throw new Error(
			"Full Work read returned no valid acceptance contract version",
		);
	const fence = { ...admittedLaneFence(item), contractVersion };
	const policy = runner.routing.reload();
	if (requestedRun.getStore()?.direct) {
		await Promise.all(
			policyExecutors(policy).map(async (executor) => {
				if (agentTraits(executor).probeKind === "hosted") {
					runner.availability[executor] = await runner.t3Availability(executor);
					return;
				}
				const definition = configuredExecutor(policy, executor);
				if (definition)
					runner.availability[executor] = await runner.configuredProbes(
						definition.command[0],
					);
			}),
		);
	}
	const tediStatus = runner.offers.tediStatus();
	if (!tediStatus.available || requestedRun.getStore()?.direct)
		runner.availability.tedi = tediStatus;
	const adoptedExecutor = receiptSessionExecutor(adopted?.session) as
		| LocalExecutor
		| undefined;
	if (adopted && adoptedExecutor) {
		const health = runner.availability[adoptedExecutor];
		if (health?.preflightFailed)
			throw new LocalExecutorPreflightError(health.reason);
	}
	if (item.version !== candidate.version)
		throw new Error("Work changed before admission");
	const history = await historyRead;
	const latest = history.data[0];
	if (laneState.restoringSession) {
		if (
			!latest ||
			latest.id !== receipt.attemptId ||
			latest.externalSessionKey !== receipt.session
		)
			throw new RestartResumeFallback(
				"the original Attempt is no longer current",
			);
		if (attemptEnded(latest)) {
			await runner.archiveEndedRun(receipt, latest, true);
			runner.releasedAttempts.set(latest.id, receipt);
			return;
		}
		if (!(Date.parse(latest.expiresAt ?? "") > Date.now()))
			throw new RestartResumeFallback("the original Attempt is no longer live");
	}
	const current =
		!adopted && latest?.metadata?.dispatchVersion === item.version
			? latest
			: undefined;
	const required = requiredRepository(item);
	const source = adopted
		? (adopted.sourceRepo ?? runner.options.repo)
		: required
			? await runner.sourceFor(required)
			: runner.options.repo;
	if (!source) throw new Error(`Work requires the ${required} repository`);
	const retry = failedRoute(current);
	const identityApproval = runner.identityApproval(
		String(assignedExecutor(item)),
	);
	if (!adopted && identityApproval)
		throw new RunnerIdentityApprovalError(identityApproval);
	const localFailedAttemptId = failedRoutingAttempt(previous);
	const failedAttemptId =
		current && (attemptEnvironmentFailure(current) || retry?.capacityRefused)
			? current.id
			: localFailedAttemptId;
	// A turn that still works keeps its executor and model, like a resume.
	const rejoining =
		!adopted && rejoinsLiveTurn(item, previous) ? previous : undefined;
	const resumed = adopted ?? rejoining;
	if (
		!resumed &&
		(await runner.placement.chooseTool(
			item,
			previous,
			undefined,
			failedAttemptId,
		)) !== false
	) {
		laneState.preflightPaused = true;
		return;
	}
	const chosen = resumed
		? {}
		: runner.placement.routeWithPick(item, policy, previous, failedAttemptId);
	if (
		!resumed &&
		runner.placement.canChooseSettings(item, policy) &&
		!chosen.route
	) {
		runner.log(
			"tool-choice-deferred",
			item.id,
			"The selected route is no longer eligible; retrying on a later pass",
		);
		laneState.preflightPaused = true;
		return;
	}
	const selection = resumed
		? routeAdoptedSession(
				runner.offers,
				item,
				policy,
				resumed,
				receiptSessionExecutor(resumed.session) as LocalExecutor | undefined,
			)
		: (chosen.route ??
			runner.offers.route(item, undefined, policy, {
				retry,
				stick: true,
			}));
	const executor = selection.executor;
	const executorTraits = agentTraits(executor);
	const definition = configuredExecutor(policy, executor);
	const { ownKey, keyHarnessProvider } = await resolveCredentialRoute(
		runner,
		item,
		executor,
		selection.model,
		executorTraits.ownKeys,
	);
	if (ConfiguredLocalExecutorSchema.safeParse(executor).success && !definition)
		throw new Error(`Missing executor definition for ${executor}`);
	const supportsFollowUps = !definition && executorTraits.followUps;
	if (definition) {
		const limits = laneLimitsSchema.parse(
			item.metadata?.runnerLimits ?? selection.limits ?? {},
		);
		if (hasUsageLimits(limits))
			throw new Error(`${executor} supports wall-clock limits only`);
	}
	const { declaredPin, pinnedModel } = checkRouteModelPin(
		item,
		policy,
		selection,
		Boolean(adopted),
		chosen.pick?.model,
		runner.log,
	);
	receipt.model = selection.model;
	const posted = runner.postedChoices.get(item.id);
	const clef = runnerChoice(
		[...(detail.comments ?? []), ...(posted ? [posted] : [])],
		item.version,
		failedAttemptId,
	);
	const routingMode = ResolvedRoutingModeSchema.safeParse(clef?.routingMode);
	const routeReason = RouteReasonSchema.safeParse(clef?.routeReason);
	const effort =
		selection.options?.reasoningEffort ??
		selection.options?.effort ??
		selection.effort ??
		null;
	receipt.routing = (adopted && previous?.routing) || {
		at: new Date().toISOString(),
		rule: selection.rule,
		skipped: selection.skipped,
		executor,
		configuredModel: selection.model ?? null,
		route: offeredRouteIdentity(
			{
				tool: executor,
				model: selection.model ?? null,
				provider:
					"providerCapacity" in selection
						? selection.providerCapacity?.provider
						: undefined,
			},
			effectiveProviders(runner.organizationPolicy?.policy),
		),
		difficulty: selection.difficulty,
		...(selection.tier
			? { tier: selection.tier, workKind: item.workKind }
			: {}),
		reason: selection.reason,
		balance: selection.balance ?? null,
		effort,
		policyRevision: runner.organizationPolicy?.revision ?? null,
		...(routingMode.success ? { routingMode: routingMode.data } : {}),
		headroom: selection.headroom ?? null,
		...(selection.options ? { options: selection.options } : {}),
		...(chosen.pick && {
			decider: chosen.pick.decider,
			decisionId: chosen.pick.decisionId,
			reason: chosen.pick.reason,
		}),
		clef,
		...(routeReason.success ? { routeReason: routeReason.data } : {}),
	};
	const hosted = hostedAgentAdapters.get(executor);
	const selectedRoute =
		!adopted && hosted && selection.model
			? hosted.parseRoute(selection.model)
			: undefined;
	// The provider key keeps each provider inside an instance apart
	// ("opencode/azure") for backoff and pick balancing.
	const selectedProvider = selectedRoute
		? t3ProviderKey(selectedRoute.provider, selectedRoute.model)
		: undefined;
	if (executorTraits.requiresSandboxStatusCheck) {
		const status = await runner.devinStatus();
		if (!status.available)
			throw status.reason.includes("timed out")
				? new LocalExecutorPreflightError(status.reason)
				: new Error(status.reason);
	}
	// The adopted Attempt is the live one dispatchSkip would refuse.
	const reason = adopted
		? undefined
		: (runner.needsProjectFolder(item) ??
			runner.leftToProjectRunner(item) ??
			dispatchSkip(
				item,
				detail.comments ?? [],
				runner.options.executor,
				runner.isCoordinated,
				required,
				runner.options.project,
			));
	if (reason) throw new Error(reason);
	if (
		history.data[0]?.metadata?.dispatchVersion === item.version &&
		history.data[0]?.metadata?.runQuestion
	) {
		runner.log(
			"legacy-question-held",
			item.id,
			"Waiting for an answer to the run's question. This ended run cannot accept answer messages. An organization owner/admin or the item's tedi owner/steward must record the answer in the Work description with update_work_item. The revised task can start a fresh Attempt; a Work comment alone does not resume it.",
		);
		laneState.preflightPaused = true;
		return;
	}
	const result = history.data.find(
		(attempt) =>
			attempt.outcome &&
			attempt.metadata?.dispatchVersion === item.version &&
			attempt.outcome !== "failed" &&
			attempt.outcome !== "expired" &&
			attempt.outcome !== "rejected" &&
			!cancelledWithoutVerdict(attempt, previous),
	);
	if (result && !adopted) {
		const prior = LaneResultSchema.safeParse(result.metadata?.laneResult);
		const commits = workSettlementCommits(
			WorkAttemptSettlementSchema.safeParse(result.metadata?.settlement).data,
		);
		// Recover a landed result if another dispatcher settled it.
		if (
			(result.outcome === "succeeded" ||
				result.outcome === "landed_unverified") &&
			prior.success &&
			(prior.data.outcome === "landed_unverified" ||
				result.outcome === "landed_unverified") &&
			prior.data.workItemId === item.id &&
			prior.data.workVersion === item.version &&
			prior.data.contractVersion === item.acceptanceContract?.version &&
			prior.data.outcomeText === item.acceptanceContract?.doneLooksLike &&
			commits.length
		) {
			receipt.phase = "settled";
			receipt.outcome =
				result.outcome === "landed_unverified"
					? "landed_unverified"
					: "succeeded";
			receipt.laneResult = prior.data;
			receipt.commits = commits;
			receipt.completionPending = false;
			return;
		}
		// A recorded result for this revision stays recorded, so reading
		// the history again cannot admit it: hold until the Work changes.
		receipt.held = true;
		receipt.note = `Admission held: Attempt ${result.id} already recorded a ${result.outcome} result for Work revision ${item.version}. A new Work revision is dispatched again.`;
		runner.save(path, receipt);
		runner.log("execution-held", item.id, receipt.note);
		return;
	}
	if (
		history.data.some(
			(attempt) =>
				!attempt.outcome &&
				leaseMayBeLive(attempt) &&
				attempt.id !== adopted?.attemptId,
		)
	)
		throw new Error(
			"Canonical history has a live Attempt; admission remains held",
		);
	if (!adopted) {
		const readiness = reads
			? await reads.readiness(item)
			: await readinessRead!;
		if (runner.admission.rememberAttemptLimit(candidate, readiness)) {
			laneState.preflightPaused = true;
			return;
		}
		const renewal = ownerRenewalNote(readiness.gates);
		if (renewal) {
			// Held until the Work changes: the owner's renewal is a new revision.
			receipt.phase = "deferred";
			receipt.held = true;
			receipt.note = renewal.slice(0, 1800);
			runner.save(path, receipt);
			runner.log("owner-renewal-held", item.id, receipt.note);
			laneState.preflightPaused = true;
			return;
		}
		const dependency = readiness.gates?.find(
			(gate) => gate.gate === "dependencies" && gate.evaluation === "failed",
		);
		if (dependency) {
			runner.logSkipped(item, dependency.detail);
			laneState.preflightPaused = true;
			return;
		}
		const notBeforeGate = readiness.gates?.find(
			(gate) => gate.gate === "not_before" && gate.evaluation === "failed",
		);
		const notBeforeReasons =
			readiness.ready === false &&
			Array.isArray(readiness.reasons) &&
			readiness.reasons.length > 0 &&
			readiness.reasons.every((reason) => reason.code === "not_before")
				? readiness.reasons
				: undefined;
		const notBeforeDetail =
			notBeforeGate?.detail ?? notBeforeReasons?.[0]?.detail;
		if (notBeforeDetail) {
			if (
				previous?.laneResult?.outcome === "deferred" &&
				laneDeferralAt(previous.laneResult) === undefined
			) {
				previous.sharedDeferral = true;
				previous.note = notBeforeDetail.slice(0, 1800);
				runner.save(path, previous);
				runner.log("not-before-deferred", item.id, notBeforeDetail);
				laneState.preflightPaused = true;
				return;
			}
			receipt.phase = "deferred";
			receipt.notBeforeDeferred = true;
			receipt.sharedDeferral = isSharedDeferral(notBeforeDetail);
			receipt.note = notBeforeDetail.slice(0, 1800);
			receipt.admissionRefusals = (previous?.admissionRefusals ?? 0) + 1;
			const backoff =
				Date.now() +
				Math.min(
					60 * 60_000,
					10 * 60_000 * 2 ** Math.min(receipt.admissionRefusals - 1, 3),
				);
			receipt.admissionRetryAt = notBeforeRetryAt(notBeforeDetail, backoff);
			if (interrupted) {
				Object.assign(receipt, {
					repo: interrupted.repo,
					sourceRepo: interrupted.sourceRepo,
					baseCommit: interrupted.baseCommit,
					session: interrupted.session,
					executorKey: interrupted.executorKey,
					attemptId: interrupted.attemptId,
					retainedAttemptId: interrupted.retainedAttemptId,
					admissionState: interrupted.admissionState,
					processIdentity: interrupted.processIdentity,
					outcome: interrupted.outcome,
					transportInterrupted: interrupted.transportInterrupted,
					laneResult: interrupted.laneResult,
				});
			}
			runner.save(path, receipt);
			runner.log("not-before-deferred", item.id, notBeforeDetail);
			laneState.preflightPaused = true;
			return;
		}
	}
	// A direct request or a route change since the dispatch pass can also
	// reach this point. Only a fresh read of the new assignment can launch.
	if (!adopted) {
		const reassignment = await runner.reassignRoutedWork(item, selection);
		if (reassignment) {
			laneState.preflightPaused = true;
			runner.logSkipped(item, reassignment.reason);
			return;
		}
	}
	const backoff = collectsPendingTurn(adopted)
		? undefined
		: runner.offers.routeBackoff(item, executor, selection.model);
	if (backoff && !input.savedResult) {
		laneState.preflightPaused = true;
		return;
	}
	const routeState = JSON.stringify([
		item.version,
		selection.rule,
		executor,
		selection.model,
		effort,
		selection.options,
		runner.organizationPolicy?.revision,
	]);
	if (!backoff && runner.routedSelections.get(item.id) !== routeState) {
		runner.routedSelections.set(item.id, routeState);
		runner.log(
			"routed",
			item.id,
			`${selection.rule}${selection.tier ? ` (${selection.tier})` : ""}: ${executor}${selection.model ? `/${selection.model}` : ""}${chosen.pick ? ` chosen by ${chosen.pick.decider}` : ""}; Work revision ${item.version}` +
				(selection.pace
					? `; weekly pace on track: ${describePace(selection.pace)}`
					: ""),
		);
		if (
			selection.skipped.length ||
			(selection.tiered && retry && !keepsItsTool(item))
		)
			runner.log(
				retry && !retry.capacityRefused && !retry.environmentFailure
					? "placement-escalated"
					: "placement-failover",
				item.id,
				`${retry ? `${retry.provider ?? "prior provider"} (${retry.tier}) → ` : ""}${selection.model ?? executor} (${selection.tier ?? "direct runner"})${selection.skipped.length ? `; skipped ${selection.skipped.join("; ")}` : ""}`,
			);
	}
	const maxRunning =
		!adopted && executorTraits.probeKind === "hosted"
			? policy.tools?.[executor]?.maxRunning
			: undefined;
	const sharedAccount = !input.savedResult
		? sharedAccountSlot(policy, item.orgId, executor, selection.model)
		: undefined;
	if (maxRunning !== undefined || sharedAccount) {
		const key = sharedAccount?.key;
		const hold =
			sharedAccount && !key
				? missingSharedAccountOrganization
				: reservation.claimExecutor(
						executor,
						maxRunning,
						sharedAccount && key ? { ...sharedAccount, key } : undefined,
					);
		if (hold) {
			laneState.preflightPaused = true;
			runner.log(
				"scheduler-admission-held",
				item.id,
				hold,
				undefined,
				item.version,
			);
			return;
		}
		if (key) {
			receipt.sharedAccountSlot = key;
			runner.save(path, receipt);
		}
	}
	return {
		...input,
		declaredPin,
		definition,
		executor,
		executorTraits,
		history,
		hosted,
		item,
		keyHarnessProvider,
		ownKey,
		pinnedModel,
		policy,
		required,
		selection,
		source,
		adoptedExpiry,
		selectedProvider,
		fence,
		supportsFollowUps,
	};
}

export type SelectProviderRouteResult = NonNullable<
	Awaited<ReturnType<typeof selectProviderRoute>>
>;
