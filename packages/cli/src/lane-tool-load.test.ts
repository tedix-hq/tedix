import { afterEach, expect, it } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readToolLoad, recordToolPick } from "./lane-tool-load";
import { recordRouteResult } from "./lane-route-health";
import type { Receipt } from "./lane-receipts";

const directories: string[] = [];
afterEach(() => {
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

it("prunes tool picks older than two UTC days when a new daily log is created", () => {
	const root = mkdtempSync(join(tmpdir(), "tool-load-"));
	directories.push(root);
	const now = Date.parse("2026-01-02T00:01:00Z");
	for (const name of [
		"tool-picks-2025-12-30.jsonl",
		"tool-picks-2025-12-31.jsonl",
		"tool-picks-2026-01-01.jsonl",
		"tool-picks-2025-12-30.jsonl.bak",
	]) {
		writeFileSync(join(root, name), "");
	}

	recordToolPick(root, "work", 1, "opencode", now);

	expect(readdirSync(root).sort()).toEqual([
		"tool-picks-2025-12-30.jsonl.bak",
		"tool-picks-2025-12-31.jsonl",
		"tool-picks-2026-01-01.jsonl",
		"tool-picks-2026-01-02.jsonl",
	]);
	expect(readToolLoad(root, now, true, ["opencode"]).opencode.picks).toBe(1);
});

it("does not count a run refused for capacity as a failed run", () => {
	const root = mkdtempSync(join(tmpdir(), "tool-load-"));
	directories.push(root);
	const now = Date.now();
	const receipt = (name: string, outcome: string, capacityRefused: boolean) =>
		writeFileSync(
			join(root, name),
			JSON.stringify({
				itemId: name,
				version: 1,
				phase: "settled",
				outcome,
				attemptId: `attempt-${name}`,
				routing: {
					executor: "opencode",
					at: new Date(now - 60_000).toISOString(),
					providerKey: "bedrock",
					capacityRefused,
				},
			}),
		);
	receipt("refused.json", "failed", true);
	receipt("failed.json", "failed", false);
	receipt("done.json", "succeeded", false);

	const load = readToolLoad(root, now, true, ["opencode"]);
	expect(load.opencode.recent).toEqual({ finished: 1, failed: 1, total: 2 });
});

it("shares backoff across local runners, isolated by model, until expiry or a successful probe", () => {
	const root = mkdtempSync(join(tmpdir(), "tool-load-"));
	directories.push(root);
	const first = join(root, "first-runner");
	const second = join(root, "second-runner");
	mkdirSync(first);
	mkdirSync(second);
	const now = Date.now();
	const minute = 60_000;
	const receipt: Receipt = {
		itemId: "work",
		version: 1,
		phase: "deferred",
		attemptId: "first",
		outcome: "failed",
		routing: { executor: "opencode", configuredModel: "example/one" },
		failure: { source: "runner", step: "execution", category: "runner_error" },
	};
	const backoffs = (at: number) =>
		readToolLoad(root, at, false, ["opencode"]).opencode.routeBackoffs;

	recordRouteResult(first, receipt, now);
	recordRouteResult(second, receipt, now + minute); // Same Attempt reconciled by a peer.
	const credentialFailure: Receipt = {
		...receipt,
		attemptId: "credential",
		failure: {
			source: "tedix",
			step: "preparation",
			category: "credential_exchange",
		},
	};
	recordRouteResult(second, credentialFailure, now + minute);
	writeFileSync(
		join(second, "credential.json"),
		JSON.stringify(credentialFailure),
	);
	expect(
		readToolLoad(root, now + minute, false, ["opencode"]).opencode.recent
			.failed,
	).toBe(0);
	recordRouteResult(
		second,
		{
			...receipt,
			attemptId: "task-failure",
			failure: {
				source: "agent",
				step: "execution",
				category: "agent_gave_up",
			},
		},
		now + minute,
	);
	recordRouteResult(
		second,
		{
			...receipt,
			attemptId: "other-model",
			routing: { executor: "opencode", configuredModel: "example/two" },
		},
		now + minute,
	);
	expect(backoffs(now + minute)).toBeUndefined();

	recordRouteResult(
		second,
		{ ...receipt, attemptId: "second" },
		now + 29 * minute,
	);
	expect(backoffs(now + 58 * minute)?.get("example/one")?.until).toBe(
		now + 59 * minute,
	);
	expect(backoffs(now + 58 * minute)?.has("example/two")).toBe(false);
	expect(backoffs(now + 59 * minute)).toBeUndefined();
	recordRouteResult(
		first,
		{
			...receipt,
			attemptId: "probe",
			outcome: "succeeded",
			phase: "settled",
			failure: undefined,
		},
		now + 31 * minute,
	);
	expect(backoffs(now + 32 * minute)?.has("example/one")).not.toBe(true);
});
