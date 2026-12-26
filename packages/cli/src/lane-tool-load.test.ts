import { afterEach, expect, it } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	existsSync,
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
	const expired = join(root, "tool-picks-2025-12-30.jsonl");
	const cutoff = join(root, "tool-picks-2025-12-31.jsonl");
	const backup = `${expired}.bak`;
	for (const path of [expired, cutoff, backup]) writeFileSync(path, "");

	recordToolPick(root, "work", 1, "opencode", now);

	expect(existsSync(expired)).toBe(false);
	expect(existsSync(cutoff)).toBe(true);
	expect(existsSync(backup)).toBe(true);
	expect(readToolLoad(root, now, true, ["opencode"]).opencode.picks).toBe(1);
});

it("counts recent plan picks and older open runs once per Work item", () => {
	const root = mkdtempSync(join(tmpdir(), "tool-load-"));
	directories.push(root);
	const now = Date.parse("2026-12-26T02:00:00Z");
	recordToolPick(root, "recent", 1, "t3", now - 60_000, {
		provider: "codex",
		workKind: "coding",
	});
	for (const [itemId, phase, providerKey, at] of [
		["recent", "running", "codex", now - 60_000],
		["open", "admitted", "claudeAgent", now - 90_000_000],
		["done", "settled", "claudeAgent", now - 90_000_000],
	] as const) {
		writeFileSync(
			join(root, `${itemId}.json`),
			JSON.stringify({
				itemId,
				phase,
				routing: {
					executor: "t3",
					at: new Date(at).toISOString(),
					providerKey,
				},
			}),
		);
	}
	expect(readToolLoad(root, now, true, ["t3"]).t3.providerPicks).toEqual({
		codex: 1,
		claudeAgent: 1,
	});
});

it("excludes capacity refusals and credential failures from recent run counts", () => {
	const root = mkdtempSync(join(tmpdir(), "tool-load-"));
	directories.push(root);
	for (const receipt of [
		{ itemId: "refused", outcome: "failed", capacityRefused: true },
		{
			itemId: "credential",
			outcome: "failed",
			failure: { category: "credential_exchange" },
		},
		{ itemId: "failed", outcome: "failed" },
		{ itemId: "done", outcome: "succeeded" },
	]) {
		writeFileSync(
			join(root, `${receipt.itemId}.json`),
			JSON.stringify({
				itemId: receipt.itemId,
				outcome: receipt.outcome,
				failure: receipt.failure,
				routing: {
					executor: "opencode",
					capacityRefused: receipt.capacityRefused,
				},
			}),
		);
	}

	const load = readToolLoad(root, Date.now(), true, ["opencode"]);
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
	// Tedix refused a finished run's result; the route itself worked.
	recordRouteResult(
		second,
		{
			...receipt,
			attemptId: "refused-result",
			failure: {
				source: "runner",
				step: "settlement_refused",
				category: "runner_error",
			},
		},
		now + minute,
	);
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
	expect(backoffs(now + minute)?.size ?? 0).toBe(0);

	recordRouteResult(
		second,
		{ ...receipt, attemptId: "second" },
		now + 29 * minute,
	);
	const active = backoffs(now + 58 * minute);
	expect(active?.get("example/one")?.until).toBe(now + 59 * minute);
	expect(active?.has("example/two")).toBe(false);
	expect(backoffs(now + 59 * minute)?.size ?? 0).toBe(0);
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
