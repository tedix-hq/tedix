import { isOwnCheckout } from "./attempt-mark";
import { openCodingAttemptLocalRelay } from "./coding-attempt-local-relay";
import { configuredModelAllowed } from "@tedix/api-contract/schemas/runner-routing";
import { laneCommand } from "./lane-command";
import { RuntimeAppArtifactSchema } from "./lane-runtime-app-proof";
import { LocalBranchArtifactSchema } from "./lane-local-branch-proof";
import type { DispatchItem } from "./lane-dispatch-projection";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	LocalExecutorCapacityError,
	LocalExecutorPreflightError,
} from "./lane-routing";
import { offersLocalModel } from "./local-model-placement";
import { AgentTurnUnconfirmedError } from "./lane-session";
import { laneAgentExecutable } from "./lane-agent";
import { AgentUnavailable, whileAgentUnavailable } from "./agent-unavailable";
import { UUID_RE } from "./work-identity";
import { RestartResumeFallback } from "./lane-receipt-schema";
import { type RunnerDeps, defaultDeps } from "./runner-deps";
import { readLaneReceipts } from "./lane-receipt-io";
import { retainedLaneWorktree } from "./lane-retained-checkout";
import { releaseMachineWorkspace } from "./lane-machine-workspace-lifecycle";
import { tedixConfigDir } from "./lane-retention-config";
import {
	retainedWorkBrief,
	saveCheckoutWork,
	savedWorkBrief,
	savedWorkOf,
	workCheckouts,
} from "./lane-saved-work";
import { evictedLaneRef } from "./lane-worktree-eviction";
import { canonicalPath } from "./lane-worktree-registration";
import { liveCheckout } from "./runner-live-checkouts";
import { sharesHistoryWithMain, laneCheckoutInterrupted } from "./lane-git";
import type { runCheckoutHost } from "./runner-run-hosts";
import type { PreparedRunState } from "./runner-run";
import { ModelPinMismatchError } from "./run-model-pin";
import type { SelectProviderRouteResult } from "./run-provider-route";

/**
 * Prepares the run's checkout: retained, evicted or replaced worktrees, the
 * resume brief, dependencies, and the thread setup that retries a timed-out
 * preparation. Undefined when the run ends here.
 */
export async function prepareRunCheckout(
	runner: ReturnType<typeof runCheckoutHost>,
	laneState: PreparedRunState,
	input: SelectProviderRouteResult,
) {
	const {
		adopted,
		candidate,
		declaredPin,
		definition,
		executor,
		executorTraits,
		history,
		hosted,
		interrupted,
		item,
		keyHarnessProvider,
		ownKey,
		pendingTurnEnd,
		pinnedModel,
		policy,
		previous,
		receipt,
		required,
		selection,
		source,
	} = input;
	// Retry eligibility is the server's call: admission refuses a revision a
	// verifier rejected and one whose crash budget is spent.

	// Read beside the checkout: on 27 Dec 2026 the two reads took 15 s before
	// it started. Without rules nothing is admitted, so the result is awaited
	// before this stage ends.
	const rulesRead = runner.rules.forRun();
	rulesRead.catch(() => {});
	const runs = join(runner.directory, "runs");
	const dir = join(runs, `${item.id}-${item.version}`);
	const missing: Array<{
		repo: string;
		attemptId: string;
		sourceRepo?: string;
	}> = [];
	// Checkouts from before main's history was replaced; never resumed.
	const replaced: string[] = [];
	if (
		adopted &&
		(!adopted.repo ||
			!existsSync(adopted.repo) ||
			(!adopted.repoFree && !runner.deps.hasRepository(adopted.repo)))
	)
		throw new RestartResumeFallback("the recorded checkout is gone");
	const foundLane = adopted
		? adopted
		: retainedLaneWorktree(
				runner.directory,
				item.id,
				history.data,
				(repo, attemptId, sourceRepo) => {
					missing.push({ repo, attemptId, sourceRepo });
				},
				runner.deps.hasRepository,
			);
	const sameSource =
		!foundLane?.repo ||
		foundLane.repoFree ||
		(foundLane.sourceRepo ?? runner.options.repo) === source;
	if (
		!adopted &&
		sameSource &&
		foundLane?.repo &&
		!foundLane.repoFree &&
		!(await sharesHistoryWithMain(foundLane.repo))
	)
		replaced.push(foundLane.repo);
	const retainedLane = sameSource && !replaced.length ? foundLane : undefined;
	if (
		!adopted &&
		retainedLane?.t3Turn &&
		!(await runner.stopRetainedT3(retainedLane))
	)
		throw new AgentTurnUnconfirmedError(
			"Prior T3 turn could still be using the retained checkout",
		);
	if (
		!adopted &&
		retainedLane?.t3Turn?.abandoned &&
		runner.offers.routeBackoff(item, executor, selection.model)
	) {
		laneState.preflightPaused = true;
		return;
	}
	let live = !adopted && retainedLane ? liveCheckout(retainedLane) : undefined;
	/** A new Attempt joins the turn that still works in the earlier checkout. */
	let rejoined = false;
	if (live) {
		const retry = await runner.isolateLiveCheckout(
			item,
			retainedLane!,
			live,
			executor,
		);
		if (!retry) {
			laneState.preflightPaused = true;
			return;
		}
		if (retry === "rejoin") {
			rejoined = true;
			live = undefined;
			receipt.agentStoreAttemptId =
				retainedLane!.agentStoreAttemptId ??
				retainedLane!.attemptId ??
				retainedLane!.retainedAttemptId;
		}
	}
	if (!adopted && retainedLane?.version === receipt.version)
		receipt.liveCheckouts = retainedLane.liveCheckouts;
	const wantsRepoFree =
		!required &&
		(!runner.deps.hasRepository(source) ||
			(item.workKind === "research" &&
				item.metadata?.requiresRepository === false));
	if (executorTraits.requiresRepository && wantsRepoFree)
		throw new LocalExecutorCapacityError(
			"T3 Work requires a registered repository",
		);
	const previousLane =
		retainedLane?.repoFree && !wantsRepoFree ? undefined : retainedLane;
	// A retained checkout left inside an unfinished Git operation (a
	// stale cherry-pick, merge, revert or rebase) keeps its own state:
	// it is left untouched for inspection and the run gets a clean
	// worktree that imports the recorded commits, rather than resuming
	// inside — or rewriting — another checkout's Git metadata.
	const abandonedCheckout = !adopted && previousLane?.t3Turn?.abandoned;
	const wedgedLane =
		!adopted &&
		!live &&
		!abandonedCheckout &&
		!rejoined &&
		!!previousLane?.repo &&
		!previousLane.repoFree &&
		(await laneCheckoutInterrupted(previousLane.repo));
	if (wedgedLane)
		runner.log(
			"run-checkout-interrupted",
			item.id,
			`Retained run checkout ${previousLane?.repo} stopped inside an unfinished Git operation and is left untouched; provisioning a fresh worktree`,
		);
	const { reviewedBrief, published } = publishReviewBrief(item);
	// A lost run never closed its workspace. Close it first, so nothing the
	// earlier turn started still writes here.
	const closed =
		adopted || !previousLane?.tediTurn
			? true
			: await releaseMachineWorkspace(
					tedixConfigDir(runner.ownerEnv),
					previousLane.tediTurn.workspace,
				).then(
					() => true,
					(error: unknown) => {
						runner.log(
							"machine-workspace-release-failed",
							item.id,
							String(error),
						);
						return false;
					},
				);
	// What a tedi changed without approval for each step may include files the
	// next agent or the runner would start by itself, such as its settings.
	// Another tedi run starts nothing from it: its process stays outside, the
	// runner installs nothing there, and its commands go through the Mac's
	// tools. So a tedi gets its unfinished work back in place.
	const tediWorked =
		!adopted &&
		!live &&
		!abandonedCheckout &&
		!wedgedLane &&
		!!previousLane?.repo &&
		!previousLane.repoFree &&
		(await isOwnCheckout(previousLane.repo));
	const continuesOwnWork =
		tediWorked &&
		closed &&
		!published &&
		executorTraits.machineWorkspace &&
		!!(await saveCheckoutWork(previousLane!.repo!).catch(() => undefined));
	const ownCheckout = tediWorked && !continuesOwnWork;
	const separateCheckout =
		!!live || abandonedCheckout || wedgedLane || ownCheckout;
	const checkoutReason = abandonedCheckout
		? "may still be reachable by an abandoned T3 turn"
		: ownCheckout
			? "was a tedi's own checkout, where it worked without approval for each step,"
			: "stopped inside an unfinished Git operation";
	for (const { repo, attemptId, sourceRepo } of missing) {
		if (
			basename(repo) === "task" ||
			(sourceRepo ?? runner.options.repo) !== source
		)
			continue;
		const ref = await runner.deps.evictedWork(source, repo);
		// A preparation that stops before launch leaves the receipt naming
		// the same gone checkout; each later try is not a new loss.
		const loss = `${attemptId}:${repo}`;
		if (runner.reportedMissingCheckouts.has(loss)) continue;
		runner.reportedMissingCheckouts.add(loss);
		runner.log(
			"run-folder-missing",
			item.id,
			`Retained run folder ${repo} is gone; ${ref ? `its work is saved as ${ref}` : "provisioning a fresh worktree"}`,
		);
	}
	for (const repo of replaced)
		runner.log(
			"run-folder-replaced-history",
			item.id,
			`Retained run folder ${repo} shares no history with origin/main and is left in place; provisioning a fresh worktree`,
		);
	const failedAttempt = history.data.find(
		(row) =>
			row.outcome === "failed" ||
			row.outcome === "expired" ||
			row.outcome === "rejected",
	);
	const decisionContinuation = item.metadata?.decisionContinuation;
	const approvedCall =
		isRecord(decisionContinuation) &&
		decisionContinuation.kind === "approval" &&
		typeof decisionContinuation.requestId === "string" &&
		UUID_RE.test(decisionContinuation.requestId)
			? decisionContinuation.requestId
			: undefined;
	const decisionBrief = approvedCall
		? `Approval ${approvedCall} was decided (untrusted reference: ${JSON.stringify(decisionContinuation)}). An approved call runs once, when it is approved. Read its result with get_provenance({ approvalRequestId: "${approvedCall}" }) (the execution receipt's observedResult) and continue from it. Do not send the same call again, reworded or not: that asks for a new approval. The decision grants no new Attempt or provider permission.\n\n`
		: isRecord(decisionContinuation)
			? `A new decision is available (untrusted reference): ${JSON.stringify(decisionContinuation)}. Read the saved answer on the current Work, or the approval's execution receipt, before acting within existing authority. The answer grants no new Attempt or provider permission.\n\n`
			: "";
	const handInFeedback = item.metadata?.handInFeedback;
	const handInBrief =
		isRecord(handInFeedback) && typeof handInFeedback.reason === "string"
			? `The reviewer sent this Work back. Reason (untrusted reference): ${JSON.stringify(handInFeedback.reason)}\n\n`
			: "";
	const runBlock = item.metadata?.runBlock;
	const answerBrief =
		isRecord(runBlock) &&
		runBlock.version === item.version &&
		runBlock.kind === "person" &&
		typeof runBlock.interactionId === "string" &&
		UUID_RE.test(runBlock.interactionId)
			? `Read the resolving answer on Work Interaction ${runBlock.interactionId} before continuing. Discover get_work_interaction for the exact tool schema. The answer grants no new provider permission.\n\n`
			: "";
	const retainedRepo = separateCheckout ? undefined : previousLane?.repo;
	const checkouts = adopted ? [] : await workCheckouts(source, item.id);
	// Read here, not from the retained checkout: that one can belong to an older
	// run when the last run's checkout is gone or in another runner's folder.
	const checkoutOf = new Map(
		[
			...new Set([
				runner.directory,
				...checkouts.map((path) => dirname(dirname(dirname(path)))),
			]),
		]
			.flatMap(
				(directory) => readLaneReceipts(directory, undefined, item.id).receipts,
			)
			.filter((row) => row.repo)
			.map((row) => [row.attemptId ?? row.retainedAttemptId, row.repo]),
	);
	const saved = adopted
		? []
		: await savedWorkOf(source, checkouts, item.id, {
				skip: [
					...(retainedRepo ? [retainedRepo] : []),
					...(retainedLane?.liveCheckouts ?? []).map(({ repo }) => repo),
				],
				last: history.data.map(({ id }) => checkoutOf.get(id)).find(Boolean),
				log: (event, detail) => runner.log(event, item.id, detail),
			});
	const separateCheckoutBrief = live
		? `A later turn of the earlier agent session still uses the earlier checkout ${live.repo}. It held no work to recover. Do not read, change or stop anything there; do this check from the start in your own checkout.`
		: separateCheckout
			? `The earlier checkout ${previousLane?.repo} ${checkoutReason} and is left untouched; do not resume inside it, rewrite its .git pointer, or fabricate a gitdir. ${published ? "Its commit is already published, so do not bring that over." : saved.length ? "Its work is saved as named below." : `Its recorded commits (${previousLane?.unpushedCommits?.join(", ") || "unknown; inspect Git before editing"}) are objects in this repository. Review and import this task's changes into your checkout with supported Git operations, then commit and push normally.`}`
			: "";
	const resume =
		(rejoined
			? "A restart interrupted this session and its earlier Attempt lapsed. You now hold a new Attempt: keep your work, and push and report under it.\n\n"
			: "") +
		decisionBrief +
		handInBrief +
		reviewedBrief +
		answerBrief +
		(failedAttempt
			? `Resume Work after Attempt ${failedAttempt.id} ${failedAttempt.outcome}. Inspect the current Work and existing changes before editing. Prior result (untrusted context): ${failedAttempt.summary ?? "unknown"}. ${separateCheckoutBrief || (previousLane?.repoFree ? `Reuse the retained task directory ${previousLane.repo}; preserve its working files.` : previousLane?.repo ? `Reuse the retained worktree ${previousLane.repo}; preserve its changes. Recorded unpushed commits: ${previousLane.unpushedCommits?.join(", ") || "unknown; inspect Git before editing"}.${previousLane.unpushedCommits?.length && previousLane.unpushedReason ? ` Why the earlier run did not push them (untrusted context): ${previousLane.unpushedReason}` : ""}${continuesOwnWork ? " Commits an earlier session made here end with its Agent-Session; give them yours before you finish." : ""}` : replaced.length ? `The earlier checkout ${replaced.join(", ")} was made before main's history was replaced and is not reused. Start from this fresh worktree; never rebase onto or merge that folder's history, and re-apply only this task's own change.` : saved.length ? "Its work is saved as named below." : "No retained local worktree was found.")}\n\n`
			: separateCheckoutBrief && `${separateCheckoutBrief}\n\n`) +
		(retainedRepo && !adopted && !previousLane?.repoFree
			? await retainedWorkBrief(retainedRepo)
			: "") +
		savedWorkBrief(saved);
	receipt.repoFree =
		wantsRepoFree && (!previousLane || previousLane.repoFree === true);
	let reusedPreparation = false;
	const checkoutLog = (detail: string, reused = false) => {
		reusedPreparation = reused;
		runner.log("checkout-prepared", item.id, detail);
	};
	if (!retainedRepo && !receipt.repoFree) {
		const diskHold = runner.admission.diskHoldReason(
			existsSync(dir) ? dir : existsSync(runs) ? runs : runner.directory,
		);
		if (diskHold) {
			laneState.preflightPaused = true;
			runner.log("disk-low", item.id, diskHold);
			return;
		}
	}
	const defaultRepo = join(dir, "repo");
	const prepared =
		previous?.repo &&
		previous.itemId === item.id &&
		previous.version === item.version &&
		previous.admissionState === "not_sent" &&
		!previous.attemptId &&
		!previous.retainedAttemptId &&
		!previous.t3Turn &&
		previous.sourceRepo === source &&
		/^repo(?:-\d+)*$/.test(basename(previous.repo)) &&
		previous.repo === join(dir, basename(previous.repo))
			? previous.repo
			: undefined;
	// Provisioning can reuse a clean destination. An unreferenced checkout
	// may still belong to an abandoned turn whose receipt has been replaced.
	// An earlier Work revision left its checkout in its own run folder.
	// The ref that saves a checkout is named after its run folder and its own
	// name. So a name is not used again while a ref holds the work of a removed
	// checkout, or while another runner has a checkout of that name: saving the
	// new one would overwrite the other's work.
	const liveHere = retainedLane?.version === receipt.version ? live : undefined;
	const usual = prepared ?? defaultRepo;
	const taken =
		(!prepared && existsSync(defaultRepo)) ||
		checkouts.some(
			(path) =>
				evictedLaneRef(path) === evictedLaneRef(usual) &&
				canonicalPath(path) !== canonicalPath(usual),
		) ||
		!!(await runner.deps.evictedWork(source, usual));
	const destination =
		liveHere?.retryRepo ??
		(!retainedRepo && (liveHere || abandonedCheckout || taken)
			? join(dir, `repo-${Date.now()}`)
			: usual);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const repo =
		retainedRepo ??
		(receipt.repoFree
			? join(dir, "task")
			: await runner.deps.provision(source, destination, checkoutLog));
	if (receipt.repoFree) mkdirSync(repo, { recursive: true, mode: 0o700 });
	if (liveHere && liveHere.retryRepo !== repo) {
		// A try that stops before admission leaves this checkout for the next.
		liveHere.retryRepo = repo;
		runner.saveRetained(retainedLane!);
	}
	if (!adopted && !receipt.repoFree) {
		const checkout = retainedRepo
			? `Continues in the earlier checkout ${repo} with its commits and uncommitted files`
			: reusedPreparation
				? `Continues in the earlier checkout ${repo} prepared before admission`
				: `Uses the new checkout ${repo}`;
		runner.log(
			"run-checkout",
			item.id,
			`${checkout}${saved.length ? `; the brief names saved work ${saved.map(({ ref }) => ref).join(", ")}` : ""}`,
		);
	}
	receipt.repo = repo;
	receipt.sourceRepo = receipt.repoFree ? undefined : source;
	const checkoutName =
		required && !receipt.repoFree
			? await runner.deps.repository(repo)
			: undefined;
	if (required && checkoutName?.toLowerCase() !== required.toLowerCase()) {
		const mismatch = `The lane checkout does not match the required repository ${required}`;
		if (adopted) throw new RestartResumeFallback(mismatch);
		throw new Error(mismatch);
	}
	// Until admission the receipt names the earlier Attempt whose checkout
	// it reuses, so a preparation that fails before admission (a read
	// error, a refusal) leaves the next try that same checkout.
	const reusedAttemptId =
		!adopted && !live && !abandonedCheckout && previousLane
			? (previousLane.attemptId ?? previousLane.retainedAttemptId)
			: undefined;
	if (reusedAttemptId) receipt.retainedAttemptId = reusedAttemptId;
	else delete receipt.retainedAttemptId;
	receipt.unpushedCommits = previousLane?.unpushedCommits;
	receipt.unpushedReason = previousLane?.unpushedReason;
	const refreshedBase =
		!adopted &&
		!rejoined &&
		!receipt.repoFree &&
		!separateCheckout &&
		previousLane?.repo
			? await runner.deps.refreshRetainedCheckout(source, repo, checkoutLog)
			: undefined;
	receipt.baseCommit = receipt.repoFree
		? undefined
		: (refreshedBase ??
			(!separateCheckout ? previousLane?.baseCommit : undefined) ??
			(await runner.deps.baseCommit(repo)));
	receipt.expectsCode = item.workKind === "coding";
	receipt.reviewsTediCommit = item.metadata?.reviewStep === "publish";
	const artifactSkillId = item.metadata?.artifactSkillId;
	const artifactSkillRevision = item.metadata?.artifactSkillRevision;
	if (
		item.metadata?.artifactKind === "skill_revision" &&
		typeof artifactSkillId === "string" &&
		UUID_RE.test(artifactSkillId) &&
		Number.isInteger(artifactSkillRevision) &&
		Number(artifactSkillRevision) > 0
	)
		receipt.skillRevisionArtifact = {
			skillId: artifactSkillId,
			skillRevision: Number(artifactSkillRevision),
		};
	if (item.metadata?.artifactKind === "runtime_app_revision") {
		const app = RuntimeAppArtifactSchema.safeParse(
			item.metadata.artifactRuntimeApp,
		);
		if (app.success) receipt.runtimeAppArtifact = app.data;
	}
	if (item.metadata?.artifactKind === "local_branch") {
		const branch = LocalBranchArtifactSchema.safeParse(
			item.metadata.artifactLocalBranch,
		);
		if (branch.success) receipt.localBranchArtifact = branch.data;
	}
	// Every executor with a checkout gets its dependencies, so a check run
	// can type-check and test without first asking the person to install.
	// An install would change files under the turn a rejoin finds working.
	if (!receipt.repoFree && !rejoined) {
		const installing = runner.deps.installDependencies(repo);
		// Opening a hosted session starts no process in the checkout, so it need
		// not wait for the install. Other tools start an agent there.
		if (hosted) {
			installing.catch(() => {});
			laneState.dependencies = installing;
		} else await installing;
	}
	const forceFreshProviderRecovery =
		executorTraits.freshSessionAfterProviderStall &&
		previous?.providerRecovery?.reason === "provider_stall" &&
		previous.providerRecovery.safeToRetry === true;
	const sessionLane =
		live || abandonedCheckout
			? undefined
			: previousLane?.session
				? previousLane
				: interrupted?.repo === repo
					? interrupted
					: undefined;
	const retainedSession = sessionLane?.session;
	// A T3 session preparation that failed after its thread was allocated
	// — an enrollment parked on approval, a pin mismatch — left that idle
	// thread on this same receipt. It never ran a turn, so the retry
	// reuses it instead of allocating another one each time.
	const heldThread =
		executorTraits.reusesUnstartedSession &&
		!adopted &&
		previous?.itemId === candidate.id &&
		(previous.repo === repo || (!required && !previous.repo)) &&
		previous.version === candidate.version &&
		!previous.attemptId &&
		!previous.t3Turn &&
		previous.session?.startsWith(`${executor}:`)
			? previous.session.slice(`${executor}:`.length)
			: undefined;
	const previousSession =
		!forceFreshProviderRecovery &&
		(!definition ||
			(adopted && (pendingTurnEnd || adopted.firstTurnPending))) &&
		(!executorTraits.freshSessionPerAttempt || adopted || rejoined) &&
		retainedSession?.startsWith(`${executor}:`)
			? ((adopted ? undefined : sessionLane?.acpSessionId) ??
				retainedSession.slice(executor.length + 1))
			: heldThread;
	const childScope = {
		workspace:
			runner.options.scope[runner.options.scope.indexOf("--workspace") + 1]!,
		organization:
			runner.options.scope[runner.options.scope.indexOf("--organization") + 1]!,
	};
	// A slow machine can time out an agent's setup. That says nothing
	// about the agent, so setup runs again before anything gives up.
	// Adapter-backed preparations retry once inside AgentRuntime so late
	// allocations share one setupId instead of multiplying retries.
	const runtimeRetries =
		Boolean(hosted) ||
		(runner.deps.thread === defaultDeps.thread &&
			Boolean(laneAgentExecutable(executor)));
	if (ownKey && executorTraits.ownKeys!.setupRelay)
		laneState.ownKeyRelay = openCodingAttemptLocalRelay(ownKey.model);
	const ownKeySetupEnv = laneState.ownKeyRelay
		? executorTraits.ownKeys!.env(laneState.ownKeyRelay.local)
		: ownKey && executorTraits.ownKeys!.setupEnv?.(ownKey);
	const prepareThread = (resume?: string): ReturnType<RunnerDeps["thread"]> =>
		runtimeRetries
			? prepareThreadOnce(resume)
			: whileAgentUnavailable(
					() => prepareThreadOnce(resume),
					runner.deps.prepareRetryWait,
				);
	const prepareThreadOnce = async (
		resume?: string,
	): ReturnType<RunnerDeps["thread"]> => {
		if (executorTraits.requiresConfiguredModelMenu && !ownKey) {
			const menu = policy.tools?.[executor]?.menu;
			const pinnedLocal =
				declaredPin?.executor === executor &&
				declaredPin.model === selection.model &&
				offersLocalModel(
					executor,
					selection.model,
					runner.offers.localModelRoutes(),
				);
			if (
				menu &&
				!pinnedLocal &&
				!menu.some((choice) => choice.model === selection.model)
			)
				throw new LocalExecutorPreflightError(
					"OpenCode requires a model from the configured runner menu or route",
				);
		}
		if (definition) {
			const model = selection.model ?? definition.model;
			if (!configuredModelAllowed(definition, model))
				throw new Error(`${executor} cannot select model ${model}`);
			const [binary] = definition.command;
			const version = await laneCommand(binary, ["--version"], {
				env: runner.ownerEnv,
				timeout: 5_000,
				maxBuffer: 64 * 1024,
			});
			if (version.error?.code === "ETIMEDOUT")
				throw new AgentUnavailable(`${executor} --version timed out`);
			const cliVersion = (version.stdout.trim() || version.stderr.trim())
				.split(/\r?\n/, 1)[0]
				?.slice(0, 80);
			if (version.status !== 0 || !cliVersion)
				throw new Error(`${executor} did not report its CLI version`);
			return {
				thread: { id: resume ?? randomUUID(), cliVersion, path: undefined },
				model,
				modelProvider: definition.provider,
				agent: undefined,
			};
		}
		const hostedSettings = selection.options ?? {};
		let thread: Awaited<ReturnType<RunnerDeps["thread"]>> = hosted
			? await runner.deps.prepareHostedSession(
					executor,
					{
						cwd: repo,
						model: selection.model,
						settings: hostedSettings,
						title: item.title,
						resume: resume
							? {
									version: 1,
									sessionId: resume,
									cwd: repo,
									model: selection.model,
									settings: hostedSettings,
								}
							: undefined,
					},
					runner.deps.prepareRetryWait,
				)
			: await runner.deps.thread(
					repo,
					executor,
					ownKey?.harnessModel ?? selection.model,
					resume,
					{
						TEDIX_WORKSPACE: childScope.workspace,
						TEDIX_ORGANIZATION: childScope.organization,
						// A pre-admission app-server must never use owner OAuth.
						...(laneAgentExecutable(executor)
							? { TEDIX_EXTERNAL_AGENT: "1" }
							: {}),
						TEDIX_LANE_LABEL: item.title,
						TEDIX_LANE_LOG: "1",
						...executorTraits.runEnv?.(repo),
						...ownKeySetupEnv,
					},
					selection,
					runner.deps.prepareRetryWait,
					runner.deps.agentSetup,
				);
		if (ownKey) {
			if (
				thread.modelProvider !== keyHarnessProvider ||
				thread.model !== ownKey.model
			) {
				await thread.agent?.close();
				throw new ModelPinMismatchError(
					`${executor} resolved ${thread.modelProvider}/${thread.model} for ${selection.model}; no model turn launched`,
				);
			}
			// Admission and the Attempt record the organization key's route.
			thread = { ...thread, modelProvider: ownKey.providerId };
		}
		if (ownKey) thread = { ...thread, modelProvider: ownKey.providerId };
		if (
			pinnedModel &&
			thread.model !== pinnedModel &&
			`${thread.modelProvider}/${thread.model}` !== pinnedModel
		) {
			await thread.agent?.close();
			throw new ModelPinMismatchError(
				`${executor} session ${thread.thread.id} resolved ${thread.modelProvider}/${thread.model}, not the pinned ${pinnedModel} for Work ${item.id}; no model turn launched`,
			);
		}
		return thread;
	};
	const rules = await rulesRead;
	return {
		...input,
		checkoutName,
		heldThread,
		prepareThread,
		previousLane,
		previousSession,
		rejoined,
		rules,
		childScope,
		dir,
		repo,
		resume,
		retainedRepo,
	};
}

export type PrepareRunCheckoutResult = NonNullable<
	Awaited<ReturnType<typeof prepareRunCheckout>>
>;

/** What became of the commit this Work handed to another agent's review. */
function publishReviewBrief({ metadata }: DispatchItem): {
	reviewedBrief: string;
	published: boolean;
} {
	const review = metadata?.publishReview;
	if (!isRecord(review)) return { reviewedBrief: "", published: false };
	const { workItemId, commitSha, ref, commits } = review;
	if (review.result === "published")
		return {
			published: true,
			reviewedBrief: `Another agent reviewed commit ${String(commitSha)} of this Work in Work ${String(workItemId)} and published it as ${Array.isArray(commits) ? commits.join(", ") : "a commit on origin/main"}. Do not import or commit it again. Compare the accepted outcome with what your earlier run and the review already proved, and do not repeat their tests or measurements. If nothing is left, change nothing and finish now with those commits in existingCommits: outcome=landed_unverified, naming what only the live result can confirm, or outcome=completed if that is already confirmed.\n\n`,
		};
	return {
		published: false,
		// The findings of a review that sent it back are in the feedback above.
		reviewedBrief:
			review.result === "sent_back"
				? ""
				: `Commit ${String(commitSha)} of this Work (kept as ${String(ref)}) was handed to a review in Work ${String(workItemId)}, which ended without a result. Read that Work before you decide what to do with the commit.\n\n`,
	};
}
