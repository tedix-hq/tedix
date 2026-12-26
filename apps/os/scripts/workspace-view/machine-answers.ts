import { setTimeout as delay } from "node:timers/promises";
import {
	MACHINE_TOOL_CALL_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_TIMEOUT_ERROR,
} from "@tedix/api-contract/schemas/machine-constants";
import {
	ClaimMachineToolCallsResultSchema,
	MachineToolCallSchema,
	RequestMachineToolCallResultSchema,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import type { Page } from "playwright";

/** One stand-in computer, reused by every run. No program runs behind it. */
const machineName = "answer-check";
const reporterId = "answer-check";
/** Takes no input, and fails after the shortest wait when nothing answers. */
const tool = "read_health";
const replyWaitMs = 20_000;
const silenceMs = 8_000;

/**
 * Plays a computer in a test organization and checks which answers Tedix
 * confirms: a stored answer and its exact repeat, but not a changed answer or
 * one that arrives after the call timed out. It uses only what any signed-in
 * admin may call, and never exports or restores machine state.
 */
export async function checkMachineAnswers(page: Page, osUrl: string) {
	const { origin } = new URL(osUrl);
	await page.goto(new URL("/work", origin).href, {
		waitUntil: "domcontentloaded",
	});
	const call = async (procedure: string, input: object): Promise<unknown> => {
		const { status, body } = await page.evaluate(
			async ([path, json]) => {
				const response = await fetch(path, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ json }),
				});
				return { status: response.status, body: await response.text() };
			},
			[`/api/rpc/${procedure}`, input] as const,
		);
		if (status !== 200)
			throw new Error(`${procedure} was refused (HTTP ${status}).`);
		return (JSON.parse(body) as { json: unknown }).json;
	};
	const report = (on: boolean) =>
		call("dispatcherHealth/report", {
			reporterId,
			executor: "answer-check",
			lane: "answer-check",
			running: on,
			observedAt: new Date().toISOString(),
			lastAdmissionAt: null,
			topReason: null,
			machineName,
			machineTools: on ? [tool] : [],
		});
	const read = async (callId: string) =>
		MachineToolCallSchema.parse(
			await call("machines/readToolCall", { callId }),
		);

	await report(true);
	let socket: WebSocket | undefined;
	let ping: ReturnType<typeof setInterval> | undefined;
	try {
		const { connection } = ClaimMachineToolCallsResultSchema.parse(
			await call("machines/claimToolCalls", {
				reporterId,
				machineName,
				limit: 1,
			}),
		);
		if (!connection) throw new Error("Tedix offered no live connection.");
		const open = new WebSocket(connection.url, [`bearer-${connection.ticket}`]);
		socket = open;
		const received: { callId?: string; answered?: string }[] = [];
		let closed = "";
		open.addEventListener("message", ({ data }) => {
			if (typeof data === "string" && data.startsWith("{"))
				received.push(JSON.parse(data));
		});
		open.addEventListener("close", ({ code }) => {
			closed = `The live connection closed (${code}).`;
		});
		/** True once a new message matches; false after `ms` without one. */
		const hears = async (
			match: (message: (typeof received)[number]) => boolean,
			ms: number,
		) => {
			const deadline = Date.now() + ms;
			for (;;) {
				const index = received.findIndex(match);
				if (index >= 0) {
					received.splice(index, 1);
					return true;
				}
				if (closed) throw new Error(closed);
				if (Date.now() >= deadline) return false;
				await delay(100);
			}
		};
		const deadline = Date.now() + replyWaitMs;
		while (open.readyState !== WebSocket.OPEN) {
			if (closed || Date.now() > deadline)
				throw new Error(closed || "The live connection did not open.");
			await delay(100);
		}
		ping = setInterval(() => open.send("ping"), 30_000);

		const receiveCall = async () => {
			const { callId } = RequestMachineToolCallResultSchema.parse(
				await call("machines/requestToolCall", {
					machine: machineName,
					tool,
				}),
			);
			if (!(await hears((message) => message.callId === callId, replyWaitMs)))
				throw new Error("The queued call did not reach the connection.");
			return callId;
		};
		const confirmed = (answer: { callId: string }, ms: number) => {
			open.send(JSON.stringify(answer));
			return hears((message) => message.answered === answer.callId, ms);
		};
		const expect = (ok: boolean, failure: string) => {
			if (!ok) throw new Error(failure);
		};

		// This call gets no answer in time. It runs out while the others are checked.
		const lateCallId = await receiveCall();
		const timedOutBy =
			Date.now() + MACHINE_TOOL_CALL_ANSWER_WINDOW_MS + replyWaitMs;

		const callId = await receiveCall();
		const answer = { callId, ok: true, result: "first answer" };
		expect(
			await confirmed(answer, replyWaitMs),
			"The first answer was not confirmed.",
		);
		expect(
			await confirmed(answer, replyWaitMs),
			"The exact repeat was not confirmed.",
		);
		// The connection remembers the exact message. An error on a successful
		// answer is not stored, so this repeat has to be matched in the store.
		expect(
			await confirmed({ ...answer, error: "not stored" }, replyWaitMs),
			"The store did not recognise the answer it holds.",
		);
		expect(
			!(await confirmed({ ...answer, result: "changed" }, silenceMs)),
			"A changed answer was confirmed.",
		);
		const kept = await read(callId);
		expect(
			kept.status === "done" && kept.result === answer.result,
			"The stored answer changed.",
		);

		const isTimedOut = async () => {
			const { status, error, result } = await read(lateCallId);
			return (
				status === "failed" &&
				error === MACHINE_TOOL_CALL_TIMEOUT_ERROR &&
				result === undefined
			);
		};
		while (!(await isTimedOut())) {
			expect(Date.now() < timedOutBy, "The unanswered call did not time out.");
			await delay(2_000);
		}
		expect(
			!(await confirmed(
				{ callId: lateCallId, ok: true, result: "late" },
				silenceMs,
			)),
			"A late answer was confirmed.",
		);
		expect(await isTimedOut(), "A late answer changed the timed-out call.");
		// Silence proves a refusal only while the connection still answers.
		expect(
			await confirmed(answer, replyWaitMs),
			"The connection stopped confirming answers.",
		);
		return {
			origin,
			callId,
			lateCallId,
			exactRepeatConfirmed: true,
			changedAnswerRefused: true,
			lateAnswerRefused: true,
		};
	} finally {
		clearInterval(ping);
		socket?.close();
		// Leave the stand-in computer switched off.
		await report(false);
	}
}
