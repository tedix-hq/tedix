import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { refusalSentence } from "../../../scripts/dev/push-gate-failure";
import {
	completedResult,
	fixture,
	item,
	until,
} from "./runner-serve.test-support";

it("settles a session expiry during execution with a safe Work blocker", async () => {
	const f = fixture();
	f.items.splice(1);
	f.control.duringTurn = () => {
		throw new Error("Session credential has expired: private diagnostics");
	};
	const dispatcher = f.restart();
	await dispatcher.tick();
	await dispatcher.drain();
	const settle = f.events.find((event) => event.verb === "settle")!;
	expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("expired");
	expect(settle.input?.metadata).toMatchObject({
		failureCategory: "credential_expired",
	});
	const comments = f.events.filter((event) => event.verb === "comment");
	expect(JSON.stringify(comments)).toContain(
		"Blocked on an expired credential",
	);
	expect(JSON.stringify(comments)).not.toContain("private diagnostics");
});

describe("push conflict recovery", () => {
	it.each([
		{ reason: "conflict", turns: 2, recovered: true },
		{ reason: "conflict", turns: 3, recovered: false },
		{ reason: "replaced-history", turns: 1, recovered: false },
	] as const)(
		"$reason settles after $turns turn(s), recovered $recovered",
		async ({ reason, turns, recovered }) => {
			const f = fixture();
			f.items[0]!.workKind = "coding";
			const result = completedResult(f.items[0]!);
			f.control.codexResultFile = JSON.stringify({
				...result,
				outcome: "incomplete",
				remaining: refusalSentence({ reason }),
			});
			const sessions: string[] = [];
			f.control.duringTurn = (sessionKey) => {
				sessions.push(sessionKey);
			};
			await f.dispatcher.tick();
			for (let turn = 1; turn <= turns; turn++) {
				await until(() => f.releases.length === turn);
				if (turn > 1) {
					expect(f.briefs[turn - 1]).toContain("rebase your existing commits");
					expect(f.briefs[turn - 1]).toContain("run bun run push again");
					expect(
						f.events.filter((event) => event.verb === "settle"),
					).toHaveLength(0);
				}
				if (recovered && turn === turns) {
					f.control.commits = ["b".repeat(40)];
					f.control.codexResultFile = JSON.stringify({
						...result,
						outcome: "landed_unverified",
						unverified: "Awaiting live verification",
					});
				}
				f.releases[turn - 1]!();
			}
			await f.dispatcher.drain();
			expect(sessions).toHaveLength(turns);
			expect(new Set(sessions).size).toBe(1);
			expect(
				f.events.filter(
					(event) => event.args[4] === "work" && event.verb === "start",
				),
			).toHaveLength(1);
			const settlements = f.events.filter((event) => event.verb === "settle");
			expect(settlements).toHaveLength(1);
			const settle = settlements[0]!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				recovered ? "landed_unverified" : "rejected",
			);
			if (!recovered)
				expect(settle.input?.metadata).toMatchObject(
					reason === "conflict"
						? { failureCategory: "push_conflict", failureClass: "environment" }
						: { failureCategory: "agent_gave_up", failureClass: "task" },
				);
		},
	);
});

describe("push recovery after an agent turn ends", () => {
	const stoppedPush =
		'error: script "push" was terminated by signal SIGTERM (Polite quit request)';

	it.each(["passed", "failed", "interrupted"] as const)(
		"keeps the Attempt open for a queued push that later %s",
		async (terminalState) => {
			const f = fixture();
			f.items.splice(1);
			const work = f.items[0]!;
			work.workKind = "coding";
			const repo = join(f.dir, "checkout");
			f.deps.provision = () => {
				mkdirSync(repo, { recursive: true });
				return repo;
			};
			f.control.declareCompleted = false;
			f.control.codexResultFile = JSON.stringify({
				...completedResult(work),
				outcome: "incomplete",
				remaining: stoppedPush,
			});
			f.control.duringTurn = () => {
				const start = f.events.find((event) => event.verb === "start")!;
				f.control.history.data = [
					{
						id: "fictional-attempt",
						externalSessionKey: start.env.TEDIX_AGENT_SESSION,
						metadata: { dispatchVersion: work.version },
						expiresAt: new Date(Date.now() + 300_000).toISOString(),
					},
				];
			};
			const landedSha = "c".repeat(40);
			let pushes = 0;
			f.control.recoveryPush = async (_repo, env) => {
				expect(state).toBe("interrupted");
				expect(env.TEDIX_AGENT_SESSION).toBe(waiting.session);
				expect(env.TEDIX_EXTERNAL_AGENT).toBe(waiting.executorKey);
				expect(env.TEDIX_LANE_AGENT_STORE).toBe(store);
				expect(renewals).toHaveLength(2);
				pushes++;
				state = "pending";
			};
			let state: "pending" | "passed" | "failed" | "interrupted" = "pending";
			const id = "1234-5678";
			const replacementId = "1235-5679";
			const refusal = refusalSentence({ reason: "conflict" });
			f.deps.inspectPush = async (_repo, workId, session) => {
				expect(workId).toBe(work.id);
				expect(session).toBe(
					String(f.control.history.data[0]?.externalSessionKey),
				);
				return {
					id: pushes ? replacementId : id,
					state,
					refusal: state === "failed" ? refusal : undefined,
				};
			};
			const dispatcher = f.restart();
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await dispatcher.drain();
			expect(f.events.some((event) => event.verb === "settle")).toBe(false);
			expect(f.events.some((event) => event.verb === "heartbeat")).toBe(true);
			expect(f.control.cleanups).toBe(0);
			const path = join(f.dir, `${work.id}-${work.version}.json`);
			const waiting = JSON.parse(readFileSync(path, "utf8"));
			expect(waiting).toMatchObject({
				phase: "settling",
				waitingForLanding: id,
			});

			// The queued push authorizes with the lane's isolated store, which
			// the ended turn no longer renews.
			const store = join(
				f.dir,
				"runs",
				`${work.id}-${work.version}`,
				`${waiting.attemptId}-agent`,
			);
			mkdirSync(store, { recursive: true });
			const renewals: string[] = [];
			f.deps.writeLaneCredential = async (input) => {
				renewals.push(`${input.sessionKey}:${input.storeDir}`);
				return { principalKey: "fictional", expiresAt: 0, usableUntil: 0 };
			};
			writeFileSync(path, JSON.stringify({ ...waiting, recheckAt: 0 }));
			const waitingAgain = f.restart();
			await waitingAgain.tick();
			await waitingAgain.drain();
			expect(renewals).toEqual([`${waiting.session}:${store}`]);

			state = terminalState;
			if (state === "passed") f.control.commits = [landedSha];
			writeFileSync(path, JSON.stringify({ ...waiting, recheckAt: 0 }));
			const restarted = f.restart();
			await restarted.tick();
			await restarted.drain();
			if (terminalState === "interrupted") {
				expect(f.events.some((event) => event.verb === "settle")).toBe(false);
				const recheck = () => {
					const saved = JSON.parse(readFileSync(path, "utf8"));
					writeFileSync(path, JSON.stringify({ ...saved, recheckAt: 0 }));
					return saved;
				};
				recheck();
				const replacement = f.restart();
				await replacement.tick();
				await replacement.drain();
				expect(recheck().waitingForLanding).toBe(replacementId);
				state = "passed";
				f.control.commits = [landedSha];
				await replacement.tick();
				await replacement.drain();
			}
			const settlements = f.events.filter((event) => event.verb === "settle");
			expect(settlements).toHaveLength(1);
			const settle = settlements[0]!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				state === "failed" ? "failed" : "landed_unverified",
			);
			expect(pushes).toBe(terminalState === "interrupted" ? 1 : 0);
			expect(settle.args[settle.args.indexOf("--note") + 1]).not.toContain(
				stoppedPush,
			);
			if (state !== "failed")
				expect(settle.input?.settlement).toEqual({
					mode: "commit",
					commitShas: [landedSha],
				});
			if (state === "failed") {
				expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
					refusal,
				);
				expect(settle.input?.metadata).toMatchObject({
					failureCategory: "push_conflict",
				});
			}
		},
	);

	it.each([
		{ message: stoppedPush, exit: 1, lands: true },
		{ message: "Committed the fix locally.", exit: 0, lands: true },
		{ message: "Ready to push.", exit: 0, lands: true, incomplete: true },
		{ message: "Error: Codex app-server closed", exit: 1, lands: true },
		{
			message:
				"Claude exited without a result: killed with SIGKILL, usually by the system for memory (signal SIGKILL); last stderr: none",
			exit: 1,
			lands: false,
		},
	])(
		"settles from the runner's queue ticket for '$message'",
		async ({ message, exit, lands, incomplete }) => {
			const f = fixture();
			f.items.splice(1);
			const work = f.items[0]!;
			work.workKind = "coding";
			const original = "b".repeat(40);
			const rebased = "c".repeat(40);
			f.deps.provision = (_source, destination) => {
				mkdirSync(destination, { recursive: true });
				return destination;
			};
			f.control.finalMessage = message;
			f.control.declareCompleted = false;
			if (incomplete)
				f.control.codexResultFile = JSON.stringify({
					...completedResult(work),
					outcome: "incomplete",
					remaining: "The committed change still needs to land.",
				});
			f.control.telemetryOutcome = exit === 0 ? "succeeded" : "failed";
			f.control.exitCode = exit;
			f.control.unpushedCommits = [original];
			f.control.duringTurn = () => {
				const start = f.events.find((event) => event.verb === "start")!;
				f.control.history.data = [
					{
						id: "fictional-attempt",
						externalSessionKey: start.env.TEDIX_AGENT_SESSION,
						metadata: { dispatchVersion: work.version },
						expiresAt: new Date(Date.now() + 300000).toISOString(),
					},
				];
			};
			let pushes = 0;
			const refusal = "Push refused: this change conflicts with origin/main.";
			const id = "1234-5678";
			let state: "pending" | "passed" | "failed" = "pending";
			f.deps.inspectPush = async () =>
				pushes
					? { id, state, refusal: state === "failed" ? refusal : undefined }
					: undefined;
			f.control.recoveryPush = async (repo, env) => {
				expect(env.TEDIX_WORK_ID).toBe(work.id);
				expect(env.TEDIX_AGENT_SESSION).toBe(
					String(f.control.history.data[0]?.externalSessionKey),
				);
				expect(repo).toContain(work.id);
				pushes++;
			};
			const dispatcher = f.restart();
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			// An exit-0 turn without a result gets one correction turn.
			if (!incomplete) f.control.releaseTurnsImmediately = true;
			f.releases[0]!();
			await dispatcher.drain();
			expect(pushes).toBe(1);
			expect(f.events.some((event) => event.verb === "settle")).toBe(false);
			const path = join(f.dir, `${work.id}-${work.version}.json`);
			const receipt = JSON.parse(readFileSync(path, "utf8"));
			expect(receipt.waitingForLanding).toBe(id);
			state = lands ? "passed" : "failed";
			if (lands) {
				f.control.commits = [rebased];
				f.control.unpushedCommits = [];
			}
			writeFileSync(path, JSON.stringify({ ...receipt, recheckAt: 0 }));
			const restarted = f.restart();
			await restarted.tick();
			await restarted.drain();
			expect(pushes).toBe(1);
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				lands ? "landed_unverified" : "failed",
			);
			if (lands) {
				expect(settle.input?.settlement).toEqual({
					mode: "commit",
					commitShas: [rebased],
				});
				expect(settle.args[settle.args.indexOf("--note") + 1]).not.toContain(
					"Unlanded:",
				);
			} else {
				expect(settle.input?.settlement).toBeUndefined();
				expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
					refusal,
				);
			}
		},
	);
});

describe("push refused for a lapsed lane credential", () => {
	it.each([true, false])(
		"retries the push once with a renewed credential (lands: %p)",
		async (lands) => {
			const f = fixture();
			f.items.splice(1);
			const work = f.items[0]!;
			work.workKind = "coding";
			f.deps.provision = (_source, destination) => {
				mkdirSync(destination, { recursive: true });
				return destination;
			};
			const refusal = refusalSentence({ reason: "run-ended" });
			f.control.declareCompleted = false;
			f.control.codexResultFile = JSON.stringify({
				...completedResult(work),
				outcome: "incomplete",
				remaining: refusal,
			});
			f.control.unpushedCommits = ["b".repeat(40)];
			f.control.duringTurn = () => {
				const start = f.events.find((event) => event.verb === "start")!;
				f.control.history.data = [
					{
						id: "fictional-attempt",
						externalSessionKey: start.env.TEDIX_AGENT_SESSION,
						metadata: { dispatchVersion: work.version },
						expiresAt: new Date(Date.now() + 300000).toISOString(),
					},
				];
			};
			let pushes = 0;
			let state: "pending" | "passed" | "failed" = "failed";
			f.deps.inspectPush = async () => ({
				id: `ticket-${pushes}`,
				state,
				refusal: state === "failed" ? refusal : undefined,
			});
			f.control.recoveryPush = async () => {
				pushes++;
				state = "pending";
			};
			const dispatcher = f.restart();
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await dispatcher.drain();
			expect(pushes).toBe(1);
			expect(f.events.some((event) => event.verb === "settle")).toBe(false);

			state = lands ? "passed" : "failed";
			if (lands) {
				f.control.commits = ["c".repeat(40)];
				f.control.unpushedCommits = [];
			}
			const path = join(f.dir, `${work.id}-${work.version}.json`);
			const receipt = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(path, JSON.stringify({ ...receipt, recheckAt: 0 }));
			const restarted = f.restart();
			await restarted.tick();
			await restarted.drain();
			expect(pushes).toBe(1);
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				lands ? "landed_unverified" : "expired",
			);
			if (!lands) {
				expect(settle.input?.metadata).toMatchObject({
					failureCategory: "credential_expired",
					failureStep: "push",
				});
				const comments = f.events
					.filter((event) => event.verb === "comment")
					.map((event) => String(event.args));
				expect(
					comments.filter((body) =>
						body.includes("Blocked on an expired lane credential"),
					),
				).toHaveLength(1);
			}
		},
	);
});
