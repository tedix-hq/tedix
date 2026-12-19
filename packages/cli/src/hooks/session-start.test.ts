import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "./hook-json";
import { hostTuple, runSessionStart } from "./session-start";

/** Behavior checks for the bounded, read-only session brief. */
const WORK_ID = "ac651d65-a993-4e57-aa05-d4c45c78cfda";
const ORG_ID = "11111111-1111-4111-8111-111111111111";
const OBJECTIVE_ID = "22222222-2222-4222-8222-222222222222";
// Keeps this machine's own gateway cooldown and hook state out of the tests.
const CONFIG = mkdtempSync(join(tmpdir(), "tedix-session-start-"));
const organizationInfo = (organizationId: string) => ({
	structuredContent: {
		nativeContext: {
			version: 1,
			surface: "mcp-gateway",
			appId: "fixture",
			appSlug: "fixture",
			organizationId,
			actor: { authType: "oauth" },
			nativeTransportAvailable: true,
		},
	},
});
const AUTH = {
	wouldUse: "stored-login",
	workspace: "tedix",
	mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
	storedLogin: { org: "org_tedix", grantedScopes: ["mcp:work.read"] },
};

async function run(
	reads: unknown[],
	env: Record<string, string> = {},
	event: unknown = {},
	now?: Date,
): Promise<{ output: string; calls: string[][] }> {
	const calls: string[][] = [];
	const lines: string[] = [];
	await runSessionStart({
		env: { TEDIX_CONFIG_DIR: CONFIG, ...env },
		stdin: typeof event === "string" ? event : JSON.stringify(event),
		cwd: process.cwd(),
		now: now ? () => now : undefined,
		write: (line) => lines.push(line),
		read: async (args) => {
			calls.push(args);
			if (!reads.length) throw new Error("unexpected read");
			const next = reads.shift();
			if (next instanceof Error) throw next;
			return next as JsonObject;
		},
	});
	return { output: lines.join("\n"), calls };
}

function context(output: string): string {
	return JSON.parse(output).hookSpecificOutput.additionalContext;
}

function boundary(
	item: JsonObject,
	organizationId = ORG_ID,
	objective: JsonObject | null = {
		id: OBJECTIVE_ID,
		organizationId,
		title: "Reach the selected result",
		status: "active",
		successCriteria: "The selected result is delivered",
	},
): JsonObject {
	const projectId = item.projectId;
	return {
		item: {
			id: WORK_ID,
			organizationId,
			objectiveId: objective ? OBJECTIVE_ID : null,
			...item,
		},
		project:
			typeof projectId === "string"
				? {
						id: projectId,
						organizationId,
						objectiveId: objective ? OBJECTIVE_ID : null,
						targetDate: null,
					}
				: null,
		objective,
	};
}

async function brief(
	outcome: string,
	attempts: unknown[] = [],
	source = "startup",
): Promise<string> {
	const item = boundary({
		title: "Selected task",
		disposition: "accepted",
		acceptanceContract: { doneLooksLike: outcome },
	});
	const { output } = await run(
		[AUTH, item, { data: attempts }],
		{
			TEDIX_PLUGIN_PREFLIGHT: "1",
			TEDIX_WORKSPACE: "tedix",
			TEDIX_WORK_ITEM_ID: WORK_ID,
		},
		{ source },
	);
	return context(output);
}

describe("tedix hooks session-start", () => {
	test("connect routes the selected org and rejects cross-org Work", async () => {
		const binding = {
			status: "bound",
			workspace: "connect",
			org: "org_target",
			organization: "org_target",
			mcpUrl: "https://connect.mcp.tedix.dev/mcp",
			projectId: "project-id",
			workItemId: WORK_ID,
		};
		const auth = {
			wouldUse: "stored-login",
			workspace: "connect",
			mcpUrl: binding.mcpUrl,
			storedLogin: {
				org: "incidental",
				accessToken: { selectedOrganizations: ["org_target"] },
			},
		};
		const org = ORG_ID;
		for (const actual of [org, WORK_ID]) {
			const item = boundary(
				{
					title: "Scoped task",
					projectId: "project-id",
					disposition: "accepted",
					acceptanceContract: { doneLooksLike: "Finish" },
				},
				actual,
				{
					id: OBJECTIVE_ID,
					organizationId: actual,
					title: "Reach the selected result",
					status: "active",
					successCriteria: "Finish",
				},
			);
			// The first turn probes the organization; the next reuses that answer.
			const probed = actual === org;
			const { output, calls } = await run([
				binding,
				auth,
				...(probed ? [organizationInfo(org)] : []),
				item,
				{ data: [] },
			]);
			const work = probed ? 3 : 2;
			if (probed) {
				expect(calls[2]!.slice(2, 4)).toEqual(["--organization", "org_target"]);
				expect(calls[2]).toContain("tools/call");
				expect(calls[2]).not.toContain("code");
			}
			expect(calls[work]!.slice(2, 4)).toEqual([
				"--organization",
				"org_target",
			]);
			expect(calls[work]).toContain("code");
			if (probed) expect(output).toContain("Scoped task");
			else {
				expect(output).not.toContain("Scoped task");
				expect(calls).toHaveLength(3);
			}
		}
		const { output, calls } = await run([
			binding,
			{
				...auth,
				storedLogin: { accessToken: { selectedOrganizations: ["other"] } },
			},
		]);
		expect(output).toContain("no longer selected");
		expect(calls).toHaveLength(2);
	});

	test("an observed Attempt identifies its owner without inheriting authority", async () => {
		const text = await brief("Finish the task", [
			{
				id: "attempt-id",
				attemptNumber: 2,
				runtimeState: "running",
				executorType: "external_agent",
				executorId: "executor-id",
				externalSessionKey: "codex:other-session",
				expiresAt: "1970-01-01T00:00:00Z",
			},
		]);
		expect(text).toContain("Observed Attempt attempt-id");
		expect(text).toContain("executor=external_agent:executor-id");
		expect(text).toContain("codex:other-session");
		expect(text).toContain("does not inherit its authority");
		expect(text).toContain("Verify current identity and fence before write");
		expect(text).toContain("lease=expired");
		expect(text).toContain("requires fresh admission");
	});
});

describe("owner-host Agent-Session key", () => {
	const opencode = (event: JsonObject) =>
		hostTuple(
			{ model: "claude-sonnet", model_provider: "anthropic", ...event },
			{ TEDIX_HOOK_HOST: "opencode" },
			"ses_chat",
			process.cwd(),
		);

	test("the same tuple keeps its key; a new model or harness version gets its own", () => {
		const first = opencode({ harness_version: "1.0.0" });
		expect(first?.externalSessionKey).toMatch(
			/^opencode:ses_chat:owner-host:[0-9a-f]{12}$/,
		);
		expect(opencode({ harness_version: "1.0.0" })?.externalSessionKey).toBe(
			first?.externalSessionKey,
		);
		const upgraded = opencode({ harness_version: "1.1.0" });
		const switched = opencode({
			harness_version: "1.0.0",
			model: "claude-opus",
		});
		expect(
			new Set([
				first?.externalSessionKey,
				upgraded?.externalSessionKey,
				switched?.externalSessionKey,
			]).size,
		).toBe(3);
	});
});
