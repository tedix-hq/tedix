import { existsSync } from "node:fs";
import { join } from "node:path";
import { laneChildEnv } from "./lane-child-env";
import { laneCredentialRenewal } from "./lane-credential-renewal";
import type { Receipt } from "./lane-receipts";
import {
	LaneResultRefusedError,
	LaneResultRevisionError,
} from "./lane-result-proof";
import { leaseWritesStopped } from "./runner-leases";
import type { SettlementHost } from "./runner-settlement-host";
import { lapsedCredentialRefusal } from "./runner-settlement-refusals";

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
	private queuedPushCredential(receipt: Receipt) {
		const { attemptId, session } = receipt;
		if (!attemptId || !session) return;
		const storeDir = join(
			this.host.directory,
			"runs",
			`${receipt.itemId}-${receipt.version}`,
			`${attemptId}-agent`,
		);
		if (!existsSync(storeDir)) return;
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
		const scope = this.host.options.scope;
		const refusal = await this.host.deps.pushRetained(repo, {
			...laneChildEnv(this.host.ownerEnv),
			TEDIX_WORK_ID: receipt.itemId,
			TEDIX_AGENT_SESSION: session,
			TEDIX_EXTERNAL_AGENT: receipt.executorKey,
			TEDIX_WORKSPACE: scope[scope.indexOf("--workspace") + 1],
			TEDIX_ORGANIZATION: scope[scope.indexOf("--organization") + 1],
			TEDIX_LANE_AGENT_STORE: credential?.storeDir,
		});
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
	async reconcile(receipt: Receipt, path: string) {
		const { repo, session } = receipt;
		let push: Awaited<ReturnType<SettlementHost["deps"]["inspectPush"]>>;
		if (
			receipt.attemptId &&
			repo &&
			session &&
			!receipt.repoFree &&
			!receipt.localBranchArtifact &&
			!receipt.settlementRevisionConflict &&
			(receipt.outcome === "failed" || receipt.outcome === "succeeded")
		) {
			push = await this.host.deps.inspectPush(repo, receipt.itemId, session);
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
		// A ticket already owns this delivery, even if its follower left no result.
		if (push || receipt.missingResultPush === "attempted")
			await this.host.recordUnpushedCommits(receipt);
		if (receipt.missingResultPush === "pending")
			delete receipt.missingResultPush;
		const pushRefusal = push ? push.refusal : receipt.missingResultPushRefusal;
		if (pushRefusal) {
			receipt.missingResultPushRefusal = pushRefusal;
			receipt.outcome = "failed";
		}
		return { pushRefusal };
	}
}
