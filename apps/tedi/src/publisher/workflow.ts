import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { heartbeatWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-heartbeat";
import { durableObjectNewUniqueId } from "@tedix/worker-kit/durable-objects";
import type { TediEnv } from "../types";
import { destroySandboxWithTimeout } from "../workstation/sandbox-destroy";
import { protectedPattern } from "../workstation/push-publication";
import {
	latestAttempt,
	type PublicationRequest,
	readPublicationAuthority,
} from "./authority";
import { type Candidate, refuseCandidate } from "./candidate";
import {
	BUNDLE_PATH,
	CANDIDATE_PATH,
	CHECK_LOG_PATH,
	checkCommand,
	restoreCommand,
	SKIPPED_CHECK,
} from "./container-scripts";
import {
	type Authority,
	type Checked,
	type PublicationCheck,
	type PublisherSteps,
	publishSavedCommit,
} from "./publish";
import { settlePublication } from "./settle";

const LEASE_MS = 10 * 60_000;
const POLL_MS = 15_000;
const RESTORE_TIMEOUT_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 30 * 60_000;
/**
 * The gate the checks named as failed. Repository code wrote the log, so only a
 * short plain name is copied out of it.
 */
function failedGate(log: string): string {
	const names = [...log.matchAll(/^pre-push-verdict: .*"gate":"([^"]*)"/gm)];
	const name = names
		.at(-1)?.[1]
		?.replace(/[^\w ./()-]/g, "")
		.slice(0, 80);
	return name ? ` (${name})` : "";
}

/** A Workflow step keeps at most 1 MiB. */
const MAX_CANDIDATE_BYTES = 900_000;

export class CloudPublishWorkflow extends WorkflowEntrypoint<
	TediEnv,
	PublicationRequest
> {
	override async run(
		event: Readonly<WorkflowEvent<PublicationRequest>>,
		step: WorkflowStep,
	) {
		const input = event.payload;
		// Workflow callbacks cross an RPC boundary that drops run()'s async context.
		const scoped = <T>(work: () => Promise<T>): Promise<T> =>
			withCoreStore(this.env, work, (promise) => this.ctx.waitUntil(promise));
		const steps: PublisherSteps = {
			authority: (round, before) =>
				step.do(`authority-${round}-${before}`, () =>
					scoped(async () => {
						await this.#heartbeat(input);
						return readPublicationAuthority(coreDb(this.env), input);
					}),
				),
			check: (round, authority) =>
				step.do(
					`check-${round}`,
					{ retries: { limit: 0, delay: 0 }, timeout: "45 minutes" },
					() => scoped(() => this.#check(input, authority)),
				),
			// Never retried: authority is read right before a push, not before a
			// later try. The broker reads main itself when a reply is lost.
			push: (round, authority, candidate) =>
				step.do(`push-${round}`, { retries: { limit: 0, delay: 0 } }, () =>
					scoped(async () => {
						await this.#heartbeat(input);
						const broker = this.env.PUBLISHER_BROKER;
						if (!broker) throw new Error("Publisher broker is not bound");
						return broker.publishMain({
							...authority.repository,
							...input,
							expected: candidate.main,
							next: candidate.head,
							pack: candidate.pack,
						});
					}),
				),
		};
		const result = await publishSavedCommit(
			steps,
			input.workItemId,
			protectedPattern,
		);
		await step.do("record", () =>
			scoped(() =>
				settlePublication(
					coreDb(this.env),
					input,
					result,
					new Date().toISOString(),
				),
			),
		);
		return { published: result.published };
	}

	async #heartbeat(input: PublicationRequest): Promise<void> {
		const db = coreDb(this.env);
		const attempt = await latestAttempt(db, input);
		if (!attempt) return;
		await heartbeatWorkItemAttempt(db, {
			orgId: input.organizationId,
			workItemId: input.workItemId,
			attemptId: input.attemptId,
			executor: { type: "tedi", id: input.tediId },
			...(attempt.executorSessionId && {
				sessionId: attempt.executorSessionId,
			}),
			...(attempt.externalSessionKey && {
				externalSessionKey: attempt.externalSessionKey,
			}),
			leaseTtlMs: LEASE_MS,
		});
	}

	/** One disposable computer: restore, rules, private scan, repository checks. */
	async #check(
		input: PublicationRequest,
		authority: Authority & { ok: true },
	): Promise<Checked> {
		const namespace = this.env.TEDI_WORKSTATION_RUNTIME_SANDBOX;
		const computer = namespace.get(
			durableObjectNewUniqueId(namespace, this.env),
		);
		const checks: PublicationCheck[] = [];
		const done = (name: string, passed: boolean) =>
			checks.push({ name, result: passed ? "passed" : "failed" });
		const refused = (reason: string): Checked => ({
			ok: false,
			reason,
			checks,
		});
		const run = async (command: string[], timeout: number) => {
			const process = await computer.exec(command, { timeout });
			const deadline = Date.now() + timeout + POLL_MS;
			while (Date.now() < deadline) {
				const status = await process.status();
				if (status.state === "exited") return status.exit.code;
				if (status.state === "error") break;
				await this.#heartbeat(input);
				await new Promise((resolve) => setTimeout(resolve, POLL_MS));
			}
			return null;
		};
		try {
			await computer.preparePublisher();
			await computer.writeFile(BUNDLE_PATH, authority.bundle);
			const restored = await run(
				restoreCommand(authority.handoff),
				RESTORE_TIMEOUT_MS,
			);
			done("restore onto current main", restored === 0);
			if (restored !== 0)
				return refused("The commit could not be moved onto current main.");
			const file = await computer.readFile(CANDIDATE_PATH);
			const written = String(file.content);
			if (written.length > MAX_CANDIDATE_BYTES)
				return refused("The change is too large.");
			const candidate = JSON.parse(written) as Candidate;
			const problem = refuseCandidate(
				candidate,
				input.workItemId,
				input.attemptId,
				protectedPattern,
			);
			done("branch, paths and Work-Item trailers", !problem);
			if (problem) return refused(problem);
			const scanner = this.env.PRIVATE_SCAN;
			if (!scanner) throw new Error("Private scan is not bound");
			const scan = await scanner.scan({
				orgId: input.organizationId,
				message: candidate.commits
					.map((commit) => `${commit.author}\n${commit.message}`)
					.join("\n"),
				changes: candidate.files.map(({ path, content }) => ({
					path,
					content,
				})),
			});
			done("private scan", scan.ok);
			if (!scan.ok) return refused("The private scan did not pass.");
			const exit = await run(
				checkCommand(candidate.main, candidate.head),
				CHECK_TIMEOUT_MS,
			);
			const log = await computer.readFileTail(CHECK_LOG_PATH, 64 * 1024);
			const passed = exit === 0 && !SKIPPED_CHECK.test(log.text);
			done("repository pre-push checks", passed);
			if (!passed)
				return refused(
					exit === null
						? "The repository checks did not finish."
						: `The repository checks failed or did not all run${failedGate(log.text)}.`,
				);
			return {
				ok: true,
				checks,
				candidate: {
					...candidate,
					// The text has been read; the step result stays small.
					files: candidate.files.map((entry) => ({
						...entry,
						content: entry.content === null ? null : "",
					})),
				},
			};
		} finally {
			await destroySandboxWithTimeout(computer);
		}
	}
}
