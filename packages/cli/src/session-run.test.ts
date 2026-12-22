import { afterEach, describe, expect, it } from "bun:test";
import {
	mkdtempSync,
	writeFileSync,
	readFileSync,
	rmSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSessionProcess } from "./session-run";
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
	return { args, out };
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
	it("retains a complete idempotent observation when settlement fails, then replays that same lane", async () => {
		const { args, out } = fixture();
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
		dirs.push(join(child.receipt, ".."));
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
