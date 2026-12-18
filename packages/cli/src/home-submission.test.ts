import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { McpCallOptions } from "./home-client-options";
import type { AskHomeInput } from "./home-client-home-api";
import { askHomeOnce } from "./home-submission";

const timers: ReturnType<typeof setTimeout>[] = [];
const originalSetTimeout = globalThis.setTimeout;

afterEach(() => {
	for (const timer of timers.splice(0)) clearTimeout(timer);
	spyOn(globalThis, "setTimeout").mockRestore();
});

function clock() {
	const deadlines: { ms: number | undefined; fire: () => void }[] = [];
	spyOn(globalThis, "setTimeout").mockImplementation(
		Object.assign(
			(...[callback, ms, ...args]: Parameters<typeof setTimeout>) => {
				const timer = originalSetTimeout(() => {}, 60_000);
				timers.push(timer);
				deadlines.push({
					ms,
					fire: () => {
						clearTimeout(timer);
						callback(...args);
					},
				});
				return timer;
			},
			{ __promisify__: originalSetTimeout.__promisify__ },
		),
	);
	return deadlines;
}

function deferred() {
	let resolve!: (value: unknown) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<unknown>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

function harness() {
	const ask = deferred();
	const runSet = deferred();
	const run = deferred();
	let submitted!: AskHomeInput;
	let askSignal: AbortSignal | undefined;
	let readSignal: AbortSignal | undefined;
	const client = {
		askHome: mock((input: AskHomeInput, options?: McpCallOptions) => {
			submitted = input;
			askSignal = options?.signal;
			return ask.promise;
		}),
		readHomeRunSet: mock(() => runSet.promise),
		readHomeRun: mock((_id: string, signal?: AbortSignal) => {
			readSignal = signal;
			return run.promise;
		}),
	};
	return {
		client,
		ask,
		runSet,
		run,
		get submissionId() {
			return submitted.metadata?.clientSubmissionId;
		},
		get askSignal() {
			return askSignal;
		},
		get readSignal() {
			return readSignal;
		},
		matchingRuns() {
			return {
				runs: [
					{ id: "exact-run", status: "running", metadata: submitted.metadata },
					{
						id: "other-run",
						status: "completed",
						metadata: { clientSubmissionId: "other" },
					},
				],
			};
		},
	};
}

const input = { content: "hello", conversationId: "home:cli:test" };

describe("Home submission recovery deadlines", () => {
	test("recovers only the matching submission and hydrates its answer", async () => {
		clock();
		const h = harness();
		const pending = askHomeOnce({ client: h.client, ...input, timeoutMs: 7 });
		h.ask.reject(new Error("connection closed"));
		h.runSet.resolve(h.matchingRuns());
		h.run.resolve({
			run: {
				id: "exact-run",
				status: "completed",
				metadata: {
					kernelRoute: {
						routeKind: "answer_in_home",
						answer: "Recovered answer",
					},
				},
			},
		});
		expect(await pending).toMatchObject({
			recovered: true,
			summary: { homeRunId: "exact-run", assistantText: "Recovered answer" },
		});
		expect(h.readSignal?.aborted).toBe(false);
		expect(h.client.askHome).toHaveBeenCalledTimes(1);
	});
});
