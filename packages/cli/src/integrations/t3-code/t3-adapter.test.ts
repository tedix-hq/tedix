import { afterEach, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { t3AgentIdentity } from "./t3-adapter";
import { T3Unavailable } from "./t3-connection";
import {
	isCompatibleT3Version,
	isT3StatementFailure,
	t3CliFailure,
} from "./t3-endpoint";
import { t3TurnResult } from "./t3-run-result";
import type { T3ThreadState } from "./t3-schemas";
import { normalizeT3ThreadId } from "./t3-threads";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("only accepts a terminal response from the run sent by the admitted Attempt", () => {
	const state: T3ThreadState = {
		thread: {
			threadId: "thread-1",
			status: "completed",
			latestRunId: "run-2",
			activeRunId: null,
			providerInstanceId: "example",
			model: "test-model",
			worktreePath: "/example/checkout",
			pendingRequestCount: 0,
		},
		error: null,
		messages: [
			{ role: "assistant", runId: "run-1", text: "Earlier reply" },
			{ role: "assistant", runId: "run-2", text: "Current reply" },
		],
	};
	expect(() => t3TurnResult(state, "run-1")).toThrow("different latest run");
	expect(t3TurnResult(state, "run-2")).toEqual({
		exit: 0,
		message: "Current reply",
	});
	expect(
		t3TurnResult({ ...state, messages: state.messages.slice(0, 1) }, "run-2"),
	).toMatchObject({ exit: 0 });
	// T3 answers the send before its thread lists the new run: keep waiting.
	const sent = "run:thread:thread-1:ordinal:3";
	for (const latestRunId of [null, "run:thread:thread-1:ordinal:2"])
		expect(
			t3TurnResult(
				{
					...state,
					thread: { ...state.thread, status: "running", latestRunId },
				},
				sent,
			),
		).toBeUndefined();
	// The provider continued on its own after the sent run finished: settle
	// from the sent run once the later run stops, never from the later run.
	const continued = {
		...state,
		messages: [
			{ role: "assistant", runId: sent, text: "Sent run reply" },
			{
				role: "assistant",
				runId: "run:thread:thread-1:ordinal:4",
				text: "Background task note",
			},
		],
	};
	const later = {
		...state.thread,
		latestRunId: "run:thread:thread-1:ordinal:4",
	};
	expect(
		t3TurnResult(
			{
				...continued,
				thread: {
					...later,
					status: "running",
					activeRunId: "run:thread:thread-1:ordinal:4",
				},
			},
			sent,
		),
	).toBeUndefined();
	expect(t3TurnResult({ ...continued, thread: later }, sent)).toEqual({
		exit: 0,
		message: "Sent run reply",
	});
	expect(
		t3TurnResult(
			{
				...continued,
				attempts: [{ id: "attempt-3", runId: sent, status: "failed" }],
				thread: later,
			},
			sent,
		),
	).toMatchObject({ exit: 1 });
	expect(isCompatibleT3Version("t3 v0.1.13")).toBe(true);
	expect(isCompatibleT3Version("0.1.13")).toBe(true);
	expect(isCompatibleT3Version("t3 v0.1.14")).toBe(true);
	expect(isCompatibleT3Version("0.2.0")).toBe(true);
	expect(isCompatibleT3Version("1.0.0")).toBe(true);
	expect(isCompatibleT3Version("t3 v0.1.12")).toBe(false);
	expect(isCompatibleT3Version("0.0.9")).toBe(false);
	expect(isCompatibleT3Version("unknown")).toBe(false);
});

it("reads an agent's version, account and version flag from T3's provider row", () => {
	const row = {
		instanceId: "codex",
		installed: true,
		enabled: true,
		status: "ready",
		version: "0.30.0",
		auth: { status: "authenticated", email: "dev@example.com" },
		compatibilityAdvisory: {
			status: "unsupported",
			recommendedVersion: "0.37.0",
		},
		versionAdvisory: { status: "behind_latest", latestVersion: "0.40.0" },
	};
	expect(t3AgentIdentity(row)).toEqual({
		version: "0.30.0",
		account: "dev@example.com",
		versionIssue: "unsupported",
		recommendedVersion: "0.37.0",
	});
	expect(
		t3AgentIdentity({ ...row, compatibilityAdvisory: undefined }),
	).toMatchObject({
		versionIssue: "update-available",
		recommendedVersion: "0.40.0",
	});
	expect(
		t3AgentIdentity({
			...row,
			version: null,
			auth: undefined,
			compatibilityAdvisory: undefined,
			versionAdvisory: undefined,
		}),
	).toEqual({});
});

it("normalizes retained T3 session keys only for thread lookups", () => {
	for (const sessionKey of [
		"thread-host:thread-1",
		"t3:thread-1",
		"thread-1",
	]) {
		expect(normalizeT3ThreadId(sessionKey)).toBe("thread-1");
	}
	expect(normalizeT3ThreadId("codex:session-1")).toBe("codex:session-1");
});

it("treats T3's store failure as retryable and keeps the logged cause", () => {
	const error = t3CliFailure(
		["thread", "send"],
		"[12:00:01] error SqlError: database or disk is full\nInternal error: Failed to execute statement\n",
	);
	expect(error).toBeInstanceOf(T3Unavailable);
	expect(isT3StatementFailure(error)).toBe(true);
	expect(error.message).toContain("Failed to execute statement");
	expect(error.message).toContain("disk is full");
	expect(
		t3CliFailure(["thread", "send"], "Thread not found"),
	).not.toBeInstanceOf(T3Unavailable);
});
