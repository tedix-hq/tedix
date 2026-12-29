import { existsSync } from "node:fs";
import { join } from "node:path";
import { PublishTimeout } from "../../../scripts/dev/push-timeout";
import type { PublishReport } from "../../../scripts/dev/push-ticket";
import {
	followPublished,
	forgetTicket,
	keepForReview,
	publishedCommits,
	publishedNote,
	publishSwitchesOn,
	removePublishCheckout,
	startAssignedPublish,
} from "./assigned-publish";
import { isOwnCheckout } from "./attempt-mark";
import { laneChildEnv } from "./lane-child-env";
import { machineToolsIdentity } from "./machine-tools-identity";
import { withdrawLanePush } from "./lane-landing";
import { laneCredentialRenewal } from "./lane-credential-renewal";
import {
	gitOutput,
	isCommitObjectId,
	LANE_MAIN_REF,
	withPublishBudget,
} from "./lane-git";
import { type Receipt, sendsCommitBack } from "./lane-receipts";
import {
	LaneResultRefusedError,
	LaneResultRevisionError,
} from "./lane-result-proof";
import { leaseWritesStopped } from "./runner-leases";
import type { SettlementHost } from "./runner-settlement-host";
import { lapsedCredentialRefusal } from "./runner-settlement-refusals";
import { fetchOriginMain } from "./lane-source-refresh";

const PUBLISH_POLL_MS = 2_000;

export class SettlementPush {
	constructor(private readonly host: SettlementHost) {}

	/** Lane credential renewals for runs whose push is still queued, by Attempt. */
	private readonly queuedPushCredentials = new Map<
		string,
		{ receipt: Receipt; renewal: ReturnType<typeof laneCredentialRenewal> }
	>();

	/**
	 * The turn renewed the lane's isolated credential; once it ends, only this
	 * keeps the queued push able to pass Work authorization after its gates.
	 */
	private queuedPushCredential(receipt: Receipt, create = false) {
		const { attemptId, session } = receipt;
		if (!attemptId || !session) return;
		const storeDir = join(this.runDirectory(receipt), `${attemptId}-agent`);
		if (!create && !existsSync(storeDir)) return;
		const scope = this.host.options.scope;
		let entry = this.queuedPushCredentials.get(attemptId);
		if (!entry) {
			const renewing: { receipt: Receipt } = { receipt };
			entry = Object.assign(renewing, {
				renewal: laneCredentialRenewal(
					() =>
						this.host.deps.writeLaneCredential({
							itemId: receipt.itemId,
							attemptId,
							workspace: scope[scope.indexOf("--workspace") + 1]!,
							organization: scope[scope.indexOf("--organization") + 1]!,
							sessionKey: session,
							principalKey: receipt.executorKey,
							storeDir,
						}),
					() => !leaseWritesStopped(renewing.receipt),
					(error) =>
						this.host.log(
							"landing-credential-renewal-failed",
							receipt.itemId,
							String(error),
						),
				),
			});
			this.queuedPushCredentials.set(attemptId, entry);
		}
		entry.receipt = receipt;
		return { storeDir, renewal: entry.renewal };
	}

	renewQueuedPush(receipt: Receipt) {
		void this.queuedPushCredential(receipt)?.renewal.tick();
	}
	private runDirectory(receipt: Receipt) {
		return join(
			this.host.directory,
			"runs",
			`${receipt.itemId}-${receipt.version}`,
		);
	}

	private pushEnv(receipt: Receipt, storeDir?: string): NodeJS.ProcessEnv {
		const scope = this.host.options.scope;
		return {
			...laneChildEnv(this.host.ownerEnv),
			TEDIX_WORK_ID: receipt.itemId,
			TEDIX_AGENT_SESSION: receipt.session,
			TEDIX_EXTERNAL_AGENT: receipt.executorKey,
			TEDIX_WORKSPACE: scope[scope.indexOf("--workspace") + 1],
			TEDIX_ORGANIZATION: scope[scope.indexOf("--organization") + 1],
			TEDIX_LANE_AGENT_STORE: storeDir,
		};
	}

	/**
	 * Publishes what a tedi committed in its own checkout and waits for the
	 * result. Returns nothing when this run lands no other way than before: no
	 * such checkout, no commit, or the owner's switches are off. `reconcile`
	 * records the result, also when the runner stopped during the wait.
	 */
	async publishForTedi(
		receipt: Receipt,
		path: string,
		{
			machine,
			risk,
			reviewFirst,
			waiting,
			stopped,
		}: {
			machine: string;
			risk: unknown;
			/** Why this Work's commits are reviewed whatever they change. */
			reviewFirst?: string;
			waiting: () => boolean;
			stopped: () => boolean;
		},
	): Promise<PublishReport | undefined> {
		const { repo, session, attemptId, itemId } = receipt;
		if (!repo || !session || !attemptId) return;
		const inspect = () => this.host.deps.inspectPush(repo, itemId, session);
		const log = (message: string) =>
			this.host.log("publish-slow", itemId, message);
		try {
			const report = await withPublishBudget(async () => {
				if (!(await isOwnCheckout(repo))) return;
				// Persist before inspecting or launching: settlement can continue after a restart.
				receipt.assignedPublish ??= { machine, risk, reviewFirst };
				this.host.save(path, receipt);
				return this.prepareAssignedPush(
					receipt,
					path,
					repo,
					session,
					attemptId,
					{ machine, risk, reviewFirst },
				);
			}, log);
			if (report) return this.finishAssignedPass(receipt, path, report);
			if (!receipt.assignedPublish) return;
			let push = await withPublishBudget(inspect, log);
			const followUntil = Date.now() + 8 * 60_000;
			while (push?.state === "pending") {
				if (stopped()) await withdrawLanePush(repo, itemId, session);
				if (!waiting() || Date.now() >= followUntil) return;
				void this.queuedPushCredential(receipt)?.renewal.tick();
				await new Promise((done) => setTimeout(done, PUBLISH_POLL_MS));
				push = await withPublishBudget(inspect, log);
			}
			const result =
				push?.publish ??
				(push && {
					result: "stopped" as const,
					reason: push.refusal ?? "the push left no result",
				});
			if (result?.result === "review")
				await withPublishBudget(
					() => this.holdForReview(receipt, path, repo, result),
					log,
				);
			return this.finishAssignedPass(receipt, path, result);
		} catch (error) {
			if (!(error instanceof PublishTimeout)) throw error;
			receipt.assignedPublish ??= { machine, risk, reviewFirst };
			return this.finishAssignedPass(receipt, path, {
				result: "deferred",
				reason: error.message,
			});
		}
	}

	private async finishAssignedPass(
		receipt: Receipt,
		path: string,
		report?: PublishReport,
	) {
		const pending = receipt.assignedPublish;
		if (pending && report?.result === "deferred") {
			const reason = report.reason ?? "The machine took too long to publish";
			const note = `Publishing will try again with the same commit. ${reason}.`;
			pending.retryAt = Date.now() + 60_000;
			const changed =
				!pending.problem ||
				pending.problem.split(" timed out")[0] !==
					reason.split(" timed out")[0];
			pending.problem = reason;
			receipt.recheckAt = pending.retryAt;
			this.host.save(path, receipt);
			this.host.log("publishing-deferred", receipt.itemId, note);
			if (changed)
				await this.host
					.call(
						["work", "comment", receipt.itemId, "--body", note],
						receipt.session,
						receipt.executorKey,
					)
					.catch((error) =>
						this.host.log("publish-note-failed", receipt.itemId, String(error)),
					);
		} else if (pending) {
			delete receipt.assignedPublish;
			receipt.missingResultPush = "attempted";
			this.host.save(path, receipt);
		}
		return report;
	}

	private async prepareAssignedPush(
		receipt: Receipt,
		path: string,
		repo: string,
		session: string,
		attemptId: string,
		{ machine, risk, reviewFirst }: NonNullable<Receipt["assignedPublish"]>,
	): Promise<PublishReport | undefined> {
		const { itemId } = receipt;
		const refuse = (
			result: "failed" | "stopped",
			reason: string,
		): PublishReport => {
			receipt.missingResultPush = "attempted";
			receipt.missingResultPushRefusal = `Push refused: ${reason}`.slice(
				0,
				400,
			);
			this.host.save(path, receipt);
			return { result, reason };
		};
		const head = await gitOutput(repo, ["rev-parse", "HEAD"]);
		const pending = receipt.assignedPublish!;
		if (pending.head && pending.head !== head)
			return refuse(
				"stopped",
				"the retained checkout no longer holds the tedi's finished commit",
			);
		pending.head = head;
		this.host.save(path, receipt);
		const push = await this.host.deps.inspectPush(repo, itemId, session);
		if (
			push?.head === head &&
			(push.state === "pending" || push.state === "passed")
		)
			return;
		// If following a worker timed out, its eventual check result still stands.
		if (
			push?.head === head &&
			push.publish &&
			(push.publish.result !== "deferred" || !pending.retryAt)
		)
			return;
		delete receipt.missingResultPushRefusal;
		try {
			await fetchOriginMain(repo, ["--no-tags"]);
			// A timed-out push may have landed a rebased SHA. Prove that SHA
			// against freshly fetched main before replacing its ticket.
			const prior = push?.head === head ? push.publish : undefined;
			const sent =
				prior?.result === "deferred" ? prior.attemptedSha : undefined;
			if (prior && sent && isCommitObjectId(sent)) {
				const common = await gitOutput(repo, [
					"merge-base",
					sent,
					LANE_MAIN_REF,
				]);
				if (common === sent) {
					const landed = { ...prior, result: "landed" as const };
					await this.recordPublished(receipt, path, repo, sent, landed);
					await forgetTicket(repo);
					await removePublishCheckout(repo, this.runDirectory(receipt));
					return landed;
				}
			}
			await forgetTicket(repo);
			const commits = await this.host.deps.unpushedCommits(repo);
			if (!commits.length) return;
			const attempt = {
				attemptId,
				workItemId: itemId,
				workVersion: receipt.version,
				session,
				machine,
			};
			if (
				!(await publishSwitchesOn(
					this.host.call,
					{ ...attempt, ...(reviewFirst ? { forReview: true } : {}) },
					receipt.executorKey,
				))
			)
				return receipt.runnerPublishes
					? refuse(
							"stopped",
							"the owner's switches for this task are not both on any more, or Tedix could not confirm them",
						)
					: undefined;
			if (await gitOutput(repo, ["status", "--porcelain"]))
				return refuse(
					"failed",
					"the checkout holds files that are not committed; commit or remove them",
				);
			for (const commit of commits)
				if (
					(await gitOutput(repo, [
						"show",
						"-s",
						"--format=%(trailers:key=Work-Item,valueonly)%(trailers:key=Agent-Session,valueonly)",
						commit,
					])) !== `${itemId}\n${session}`
				)
					return refuse(
						"failed",
						`commit ${commit.slice(0, 12)} does not end with exactly this Work-Item and this Agent-Session trailer`,
					);
			if (reviewFirst)
				return await this.holdForReview(receipt, path, repo, {
					result: "review",
					reason: `Another agent has to review this change first (${reviewFirst})`,
				});
			const credential = this.queuedPushCredential(receipt, true);
			await credential?.renewal.ensure();
			const env = this.pushEnv(receipt, credential?.storeDir);
			if (
				!(await startAssignedPublish({
					repo,
					runDirectory: this.runDirectory(receipt),
					request: { ...attempt, head, risk },
					env: {
						...env,
						TEDIX_PUSH_WORKSPACE: env.TEDIX_WORKSPACE,
						TEDIX_PUSH_ORGANIZATION: env.TEDIX_ORGANIZATION,
					},
				}))
			)
				return refuse(
					"stopped",
					"origin/main cannot publish a tedi's commit yet",
				);
			// If this ticket is deferred too, its reason counts and it waits again.
			delete pending.retryAt;
			this.host.save(path, receipt);
		} catch (error) {
			if (error instanceof PublishTimeout) throw error;
			this.host.log("publish-failed", itemId, String(error));
			return refuse(
				"stopped",
				`the runner could not start publishing (${String(error).slice(0, 200)})`,
			);
		}
		this.host.log("publishing", itemId, `Started publishing ${head}`);
	}

	/**
	 * The commit stays here for another agent's review. The settlement asks
	 * Tedix for that review, so a retry of it can never open a second one.
	 */
	private async holdForReview(
		receipt: Receipt,
		path: string,
		repo: string,
		report: PublishReport,
	) {
		const reason = report.reason?.trim() || "The change needs a review";
		receipt.tediCommit = {
			state: "needs_review",
			...(await keepForReview(repo, receipt)),
			machine: machineToolsIdentity(process.env).machineName,
			reason: `${reason[0]!.toUpperCase()}${reason.slice(1)}`.slice(0, 2000),
			checks: (report.checks ?? [])
				.slice(0, 50)
				.map((name) => name.slice(0, 300)),
		};
		this.host.save(path, receipt);
		return report;
	}

	private async recordPublished(
		receipt: Receipt,
		path: string,
		repo: string,
		landedSha: string,
		publish: PublishReport,
	) {
		await followPublished(repo, landedSha);
		receipt.tediCommit = {
			state: "published",
			commits: [
				...new Set([
					...(await publishedCommits(repo, landedSha, receipt)),
					...(receipt.tediCommit?.state === "published"
						? receipt.tediCommit.commits
						: []),
				]),
			].slice(0, 50),
		};
		if (receipt.publishNoted) return;
		const note = publishedNote(publish, landedSha);
		receipt.note = `${note} ${receipt.note ?? ""}`.slice(0, 1800);
		receipt.publishNoted = true;
		this.host.save(path, receipt);
		await this.host
			.call(
				["work", "comment", receipt.itemId, "--body", note],
				receipt.session,
				receipt.executorKey,
			)
			.catch((error) =>
				this.host.log("publish-note-failed", receipt.itemId, String(error)),
			);
	}

	private async queueRetainedPush(
		receipt: Receipt,
		path: string,
		repo: string,
		session: string,
		interruptedTicket?: string,
	) {
		if (!(await this.host.deps.canPushRetained(repo, receipt.itemId, session)))
			return;
		await this.host.leases.renewRun(receipt);
		await this.host.proof.checkResultFence(receipt);
		const credential = this.queuedPushCredential(receipt);
		await credential?.renewal.ensure();
		if (leaseWritesStopped(receipt)) return;
		const refusal = await this.host.deps.pushRetained(
			repo,
			this.pushEnv(receipt, credential?.storeDir),
		);
		const push = await this.host.deps.inspectPush(
			repo,
			receipt.itemId,
			session,
		);
		const replacement = push?.id === interruptedTicket ? undefined : push;
		receipt.missingResultPush = "attempted";
		receipt.missingResultPushRefusal =
			refusal ??
			(!replacement
				? "The runner's push did not register a ticket."
				: undefined);
		this.host.save(path, receipt);
		return replacement;
	}

	/** Queues the retained push; `false` means it was deferred to a later pass. */
	private async requeuePush(
		receipt: Receipt,
		path: string,
		repo: string,
		session: string,
		push: Awaited<ReturnType<SettlementHost["deps"]["inspectPush"]>>,
	) {
		try {
			this.host.save(path, receipt);
			const replacement = await this.queueRetainedPush(
				receipt,
				path,
				repo,
				session,
				push?.id,
			);
			return replacement || receipt.missingResultPushRefusal
				? replacement
				: push;
		} catch (error) {
			if (
				error instanceof LaneResultRevisionError ||
				error instanceof LaneResultRefusedError
			)
				throw error;
			this.host.log("landing-deferred", receipt.itemId, String(error));
			this.host.save(path, receipt);
			return false;
		}
	}

	/** Returns no result while landing is still pending or a retry is deferred. */
	async reconcile(
		receipt: Receipt,
		path: string,
	): Promise<{ pushRefusal?: string } | undefined> {
		const { repo, session } = receipt;
		let push: Awaited<ReturnType<SettlementHost["deps"]["inspectPush"]>>;
		if (
			receipt.attemptId &&
			repo &&
			session &&
			!receipt.repoFree &&
			!receipt.localBranchArtifact &&
			!receipt.settlementRevisionConflict &&
			// Already decided: this commit waits for a review and is never pushed.
			receipt.tediCommit?.state !== "needs_review" &&
			(receipt.outcome === "failed" || receipt.outcome === "succeeded")
		) {
			const assigned = receipt.assignedPublish;
			if (assigned) {
				if ((assigned.retryAt ?? 0) > Date.now()) {
					receipt.recheckAt = assigned.retryAt;
					this.host.save(path, receipt);
					return;
				}
				await this.host.leases.renewRun(receipt);
				const published = await this.publishForTedi(receipt, path, {
					...assigned,
					waiting: () => false,
					stopped: () => leaseWritesStopped(receipt),
				});
				if (published?.result === "deferred") return;
			}
			try {
				push = await withPublishBudget(
					() => this.host.deps.inspectPush(repo, receipt.itemId, session),
					(message) => this.host.log("publish-slow", receipt.itemId, message),
				);
			} catch (error) {
				if (!(error instanceof PublishTimeout)) throw error;
				this.host.log("landing-deferred", receipt.itemId, error.message);
				this.host.save(path, receipt);
				return;
			}
			// The worker was still running a moment ago and has since deferred.
			if (assigned && push?.publish?.result === "deferred") {
				await this.finishAssignedPass(receipt, path, push.publish);
				return;
			}
			const remaining =
				receipt.laneResult?.outcome === "incomplete"
					? receipt.laneResult.remaining
					: undefined;
			const stoppedFollower =
				receipt.outcome === "failed" &&
				(!receipt.laneResult || remaining !== undefined) &&
				!remaining?.trimStart().startsWith("Push refused:") &&
				(remaining ?? receipt.note ?? "").includes(
					'script "push" was terminated by signal SIGTERM',
				);
			if (stoppedFollower) {
				// A dead follower reports the shell's exit, not the queue's verdict.
				delete receipt.laneResult;
				receipt.note =
					"The foreground push stopped before reporting its result.";
				receipt.missingResultPush ??= "pending";
			}
			const interruptedPush =
				push?.state === "interrupted" &&
				!push.refusal?.startsWith("Push refused:") &&
				!remaining?.trimStart().startsWith("Push refused:");
			if (interruptedPush && !receipt.laneResult)
				receipt.missingResultPush ??= "pending";
			if (
				(!push || interruptedPush) &&
				!assigned &&
				receipt.missingResultPush === "pending"
			) {
				const queued = await this.requeuePush(
					receipt,
					path,
					repo,
					session,
					push,
				);
				if (queued === false) return;
				push = queued;
			}
			// A push refused only because the lane credential lapsed (the turn
			// ended, or renewal stalled under load) still holds a valid change.
			// Requeue it once with a renewed credential after checking the
			// Attempt is live; a second refusal settles as a typed blocker.
			if (
				push?.state !== "pending" &&
				lapsedCredentialRefusal(push?.refusal) &&
				!receipt.credentialPushRetried
			) {
				receipt.credentialPushRetried = true;
				this.host.log(
					"landing-credential-retry",
					receipt.itemId,
					push!.refusal!,
				);
				receipt.missingResultPush = "pending";
				delete receipt.missingResultPushRefusal;
				const queued = await this.requeuePush(
					receipt,
					path,
					repo,
					session,
					push,
				);
				if (queued === false) return;
				push = queued;
			}
		}
		if (push?.state === "pending") {
			// The hook checks the live Attempt again after the gates. Keep this
			// receipt in settling and the checkout intact until the worker exits.
			if (receipt.waitingForLanding !== push.id)
				this.host.log(
					"waiting-for-landing",
					receipt.itemId,
					`Push ticket ${push.id}`,
				);
			receipt.waitingForLanding = push.id;
			receipt.recheckAt = Date.now() + 60_000;
			this.host.save(path, receipt);
			void this.queuedPushCredential(receipt)?.renewal.tick();
			try {
				await this.host.leases.renewRun(receipt);
			} catch (error) {
				if (!receipt.leaseRejected)
					this.host.log(
						"landing-heartbeat-deferred",
						receipt.itemId,
						String(error),
					);
			}
			return;
		}
		delete receipt.waitingForLanding;
		if (receipt.attemptId) this.queuedPushCredentials.delete(receipt.attemptId);
		const inReview = () => receipt.tediCommit?.state === "needs_review";
		if ((push || inReview()) && repo)
			await removePublishCheckout(repo, this.runDirectory(receipt));
		if (push?.publish && push.landedSha && repo)
			await this.recordPublished(
				receipt,
				path,
				repo,
				push.landedSha,
				push.publish,
			);
		if (repo && push?.publish?.result === "review" && !inReview())
			await this.holdForReview(receipt, path, repo, push.publish);
		// A ticket already owns this delivery, even if its follower left no result.
		if (push || inReview() || receipt.missingResultPush === "attempted")
			await this.host.recordUnpushedCommits(receipt);
		if (receipt.missingResultPush === "pending")
			delete receipt.missingResultPush;
		if (receipt.tediCommit?.state === "needs_review") {
			const { commitSha, reason } = receipt.tediCommit;
			// The tedi's own result describes a landed change, which this is not yet.
			delete receipt.laneResult;
			delete receipt.pendingCommitProof;
			delete receipt.missingResultPush;
			delete receipt.missingResultPushRefusal;
			receipt.outcome = "cancelled";
			receipt.note = `Commit ${commitSha} is ready but not published. ${reason}. This Work continues by itself after the review.`;
			return {};
		}
		const pushRefusal = push ? push.refusal : receipt.missingResultPushRefusal;
		// What a reviewer's own push said does not change its findings.
		if (pushRefusal && !sendsCommitBack(receipt)) {
			receipt.missingResultPushRefusal = pushRefusal;
			receipt.outcome = "failed";
		}
		return { pushRefusal: sendsCommitBack(receipt) ? undefined : pushRefusal };
	}
}
