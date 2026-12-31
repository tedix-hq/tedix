import { afterEach, describe, expect, it, onTestFinished } from "bun:test";
import {
	mkdtempSync,
	writeFileSync,
	readFileSync,
	rmSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LaneTelemetryInputSchema,
	MAX_LANE_FINAL_MESSAGE,
} from "@tedix/api-contract/schemas/work-agent-sessions";
import { agentTraits } from "./agent-traits";
import { createLaneObservation } from "./lane-run-observations";
import { parseLaneResult } from "./lane-result-parse";
import { runnerFailure } from "./lane-receipt-schema";
import type { Receipt } from "./lane-receipts";
import { localRouteBackoffs, recordRouteResult } from "./lane-route-health";
import { runSessionProcess } from "./session-run";
import { SessionCommandLineError } from "./session-run-usage";
import { createLaneRunHeartbeat } from "./session-run-heartbeat";
import { codexTranscript } from "./lane-transcript-parsers";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "lane-wrapper-test-"));
	dirs.push(dir);
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Fix a fictional widget");
	const out = join(dir, "child.json");
	const script = join(dir, "child.js");
	writeFileSync(
		script,
		`require("node:fs").writeFileSync(process.argv[2], JSON.stringify({
			lane: process.env.TEDIX_LANE_ID,
			receipt: process.env.TEDIX_LANE_TELEMETRY_PATH,
		}));`,
	);
	const args = [
		"run",
		"--executor",
		"skill",
		"--project",
		"00000000-0000-4000-8000-000000000001",
		"--brief",
		brief,
		"--",
		process.execPath,
		script,
		out,
	];
	return { args, dir, out };
}
describe("lane launcher", () => {
	it.each(["{bad", "[]"])(
		"names --model-options when a hosted run receives %s",
		async (modelOptions) => {
			await expect(
				runSessionProcess([
					"run",
					"--executor",
					"t3",
					"--project",
					"00000000-0000-4000-8000-000000000001",
					"--brief",
					import.meta.path,
					"--model-options",
					modelOptions,
				]),
			).rejects.toThrow("--model-options");
		},
	);
	it.each(["--reasoning", "--permission"])(
		"names %s when a hosted run is given it, not the usage text",
		async (option) => {
			const error = await runSessionProcess([
				"run",
				"--executor",
				"t3",
				"--project",
				"00000000-0000-4000-8000-000000000001",
				"--brief",
				import.meta.path,
				option,
				"high",
			]).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(SessionCommandLineError);
			expect((error as Error).message).toContain(option);
			expect((error as Error).message).not.toContain("tedix session run");
			expect(runnerFailure(error, "execution")).toMatchObject({
				category: "invalid_command_line",
			});
		},
	);
	it("does not count a refused command line against its route", () => {
		const dir = mkdtempSync(join(tmpdir(), "lane-wrapper-test-"));
		dirs.push(dir);
		const now = Date.now();
		for (const attemptId of ["one", "two"])
			recordRouteResult(
				dir,
				{
					itemId: "00000000-0000-4000-8000-000000000001",
					version: 1,
					phase: "settled",
					attemptId,
					outcome: "failed",
					routing: { executor: "t3", configuredModel: "opencode/azure/x" },
					failure: runnerFailure(
						new SessionCommandLineError("--reasoning is not supported"),
						"execution",
					),
				} as Receipt,
				now,
			);
		expect(localRouteBackoffs(dir, now).size).toBe(0);
	});
	it("does not launch the child when registration fails", async () => {
		const { args, out } = fixture();
		await expect(
			runSessionProcess(args, {
				report: async () => {
					throw new Error("unavailable");
				},
			}),
		).rejects.toThrow("unavailable");
		expect(existsSync(out)).toBe(false);
	});
	it("reports an oversized in-flight reply without losing the review findings", async () => {
		const workItemId = "00000000-0000-4000-8000-000000000001";
		const findings = [1, 2, 3, 4].map(
			(index) => `Finding ${index}: ` + '"'.repeat(3_900),
		);
		const verdict = {
			workItemId,
			workVersion: 1,
			outcomeText: "Check the change",
			outcome: "review_verdict",
			verdict: "fail",
			findings,
		};
		const declaration = `TEDIX_LANE_RESULT ${JSON.stringify(verdict)}`;
		let observed: Record<string, unknown> | undefined;
		const { telemetry, report } = createLaneObservation({
			executor: "devin",
			options: new Map(),
			deps: {},
			traits: agentTraits("devin"),
			nativeThread: undefined,
			settings: {},
			startedAt: new Date().toISOString(),
			projectId: workItemId,
			scope: [],
			sendReport: async (input) => {
				observed = input;
				return {};
			},
		});
		const reply = `${"x".repeat(MAX_LANE_FINAL_MESSAGE - declaration.length)}\n${declaration}`;
		telemetry.finalMessage = reply;
		const heartbeat = createLaneRunHeartbeat(
			{ heartbeatMs: 1 },
			report,
			"session",
		);
		const tick = Promise.withResolvers<void>();
		const timer = heartbeat.start(() => {
			tick.resolve();
			return telemetry;
		});
		try {
			await tick.promise;
			await heartbeat.pending();
			expect(observed?.state).toBe("working");
			const sent = LaneTelemetryInputSchema.parse(observed?.telemetry);
			expect(parseLaneResult(sent.finalMessage)).toMatchObject(verdict);
			expect(telemetry.finalMessage).toBe(reply);
		} finally {
			clearInterval(timer);
		}

		// A validation failure from any other field must reject the report promise.
		await expect(
			report("session", { ...telemetry, model: "x".repeat(1_000) }),
		).rejects.toThrow("model");
	});
	it("retains a complete idempotent observation when settlement fails, then replays that same lane", async () => {
		const { args, dir, out } = fixture();
		const tempVariable = process.platform === "win32" ? "TEMP" : "TMPDIR";
		const previousTemp = process.env[tempVariable];
		onTestFinished(() => {
			if (previousTemp === undefined) delete process.env[tempVariable];
			else process.env[tempVariable] = previousTemp;
		});
		// The wrapper keeps a receipt on report failure. Own its parent even
		// when a failure prevents reading the child's receipt path.
		process.env[tempVariable] = dir;
		let calls = 0;
		expect(
			await runSessionProcess(args, {
				report: async () => {
					if (++calls > 1) throw new Error("unavailable");
					return {};
				},
			}),
		).toBe(1);
		const child = JSON.parse(readFileSync(out, "utf8"));
		const saved = JSON.parse(readFileSync(child.receipt, "utf8"));
		expect(saved.sessionKey).toBe(child.lane);
		expect(saved.telemetry.outcome).toBe("succeeded");
		let retry: Record<string, unknown> | undefined;
		expect(
			await runSessionProcess(["report", "--input-file", child.receipt], {
				report: async (input) => {
					retry = input;
					return {};
				},
			}),
		).toBe(0);
		expect(retry).toEqual(saved);
	});
	it("identifies the source of an invalid observation before reporting it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lane-report-test-"));
		dirs.push(dir);
		const path = join(dir, "observation.json");
		writeFileSync(path, "{");
		const report = async () => {
			throw new Error("unexpected report");
		};
		await expect(
			runSessionProcess(
				["report", "--input", "null", "--session-transcript", path],
				{ report },
			),
		).rejects.toThrow(/--input(?!-file)\b/);
		await expect(
			runSessionProcess(["report", "--input-file", path], { report }),
		).rejects.toThrow("--input-file");
	});
	it("does not traverse for an untrusted native thread id", () => {
		const home = mkdtempSync(join(tmpdir(), "lane-transcript-test-"));
		dirs.push(home);
		// A directory read would fail if the locator traversed this path.
		writeFileSync(join(home, "sessions"), "");
		expect(
			codexTranscript("../../other", { CODEX_HOME: home }),
		).toBeUndefined();
	});
});
