/**
 * `flow.*` — one-call ephemeral workflows for gateway Code Mode agents.
 *
 * The provider is deliberately a thin composition of the already-mounted
 * inner-tool closures (skills.record_skills, <tedi>.run_skill_workflow, ...),
 * so authorization, receipts, and evidence are identical to direct calls.
 * What is worth pinning: the draft is always ephemeral (tagged, draft,
 * validated), destructive authorization is explicit, error-shaped RESULT
 * values become throws, and run never busy-waits.
 */
import { describe, expect, it } from "vite-plus/test";
import type { NamespaceGroup } from "@tedix/mcp-shared/compact-types";
import {
	attachCodeModeReadObservations,
	codeModeCollectionReadMeta,
	codeModeReadObservationMeta,
	collectCodeModeCollectionRead,
	collectCodeModeReadObservation,
} from "./codemode-results";
import { buildFlowProvider } from "./codemode-flow";

it("batches gateway-authored collection reads outside the script result", () => {
	const observation = {
		version: 1,
		kind: "connected_collection_read",
		source: {
			appId: "00000000-0000-4000-8000-000000000001",
			appSlug: "google-gmail",
			toolName: "get_message",
			connectionProviderId: "google-gmail",
		},
		collection: "messages",
		observedAt: "2026-09-27T22:00:00.000Z",
	};
	const into: Array<{ innerCallId: string; observation: unknown }> = [];
	collectCodeModeCollectionRead({
		meta: { "io.tedix/readCollection": observation },
		executionId: "exec",
		innerCallOrdinal: 2,
		into: into as never,
	});
	collectCodeModeCollectionRead({
		meta: {
			"io.tedix/readCollection": { ...observation, collection: "../forged" },
		},
		executionId: "exec",
		innerCallOrdinal: 3,
		into: into as never,
	});
	expect(into).toEqual([{ innerCallId: "exec:2", observation }]);
	expect(codeModeCollectionReadMeta(into as never)).toEqual({
		"io.tedix/readCollections": [{ innerCallId: "exec:2", observation }],
	});
	expect(
		attachCodeModeReadObservations(
			{ isError: true, _meta: { existing: true } },
			[],
			into as never,
		),
	).toEqual({
		isError: true,
		_meta: {
			existing: true,
			"io.tedix/readCollections": [{ innerCallId: "exec:2", observation }],
		},
	});
});

it("collects validated read observations out of band with a stable inner ordinal", () => {
	const into: Array<{ innerCallId: string; receipt: unknown }> = [];
	const receipt = {
		version: 1,
		kind: "docs_file_observation",
		receiptId: "00000000-0000-4000-8000-000000000001",
		provider: { appSlug: "docs", toolName: "get_docs_file" },
		resource: {
			organizationSlug: "acme",
			siteId: "00000000-0000-4000-8000-000000000002",
			path: "index.md",
		},
		evidence: {
			contentSha256: "a".repeat(64),
			byteLength: 6,
			observedGitRevision: "b".repeat(40),
		},
		observedAt: "2026-09-22T12:00:00.000Z",
	};
	collectCodeModeReadObservation({
		meta: { "io.tedix/readObservation": receipt },
		executionId: "exec",
		innerCallOrdinal: 3,
		into: into as never,
	});
	collectCodeModeReadObservation({
		meta: {
			"io.tedix/readObservation": {
				...receipt,
				provider: { appSlug: "evil", toolName: "get_docs_file" },
			},
		},
		executionId: "exec",
		innerCallOrdinal: 4,
		into: into as never,
	});
	expect(into).toEqual([{ innerCallId: "exec:3", receipt }]);
	expect(codeModeReadObservationMeta(into as never)).toEqual({
		"io.tedix/readObservations": [{ innerCallId: "exec:3", receipt }],
	});
	expect(codeModeReadObservationMeta([])).toEqual({});
	expect(
		attachCodeModeReadObservations(
			{ isError: true, _meta: { existing: true } },
			into as never,
		),
	).toEqual({
		isError: true,
		_meta: {
			existing: true,
			"io.tedix/readObservations": [{ innerCallId: "exec:3", receipt }],
		},
	});
});

function makeGroups(
	overrides: {
		record?: (args: Record<string, unknown>) => Promise<unknown>;
		run?: (args: Record<string, unknown>) => Promise<unknown>;
		status?: (args: Record<string, unknown>) => Promise<unknown>;
		inspect?: (args: Record<string, unknown>) => Promise<unknown>;
		list?: (args: Record<string, unknown>) => Promise<unknown>;
	} = {},
) {
	const calls: Array<{ callable: string; args: Record<string, unknown> }> = [];
	const groups = new Map<string, NamespaceGroup>();
	const track =
		(
			callable: string,
			impl?: (args: Record<string, unknown>) => Promise<unknown>,
		) =>
		async (args: Record<string, unknown>) => {
			calls.push({ callable, args });
			return impl ? impl(args) : {};
		};
	groups.set("skills", {
		fns: {
			record_skills: track(
				"skills.record_skills",
				overrides.record ?? (async () => ({ entry: { id: "skill-1" } })),
			),
		},
		schemas: {},
	});
	groups.set("cto", {
		fns: {
			run_skill_workflow: track(
				"cto.run_skill_workflow",
				overrides.run ?? (async () => ({ runId: "run-1" })),
			),
			get_skill_workflow_status: track(
				"cto.get_skill_workflow_status",
				overrides.status ??
					(async () => ({
						status: "completed",
						skillId: "11111111-1111-4111-8111-111111111111",
						skillRevision: 3,
						workItemId: null,
						result: { count: 3 },
						durationMs: 1200,
					})),
			),
			inspect_skill_workflow_run: track(
				"cto.inspect_skill_workflow_run",
				overrides.inspect ?? (async () => ({ steps: [] })),
			),
			list_skill_workflow_history: track(
				"cto.list_skill_workflow_history",
				overrides.list ?? (async () => ({ runs: [] })),
			),
			start_work_item_watch: track("cto.start_work_item_watch", async () => ({
				runId: "watch-run-1",
				status: "queued",
			})),
		},
		schemas: {},
	});
	return { groups, calls };
}

function tools(groups: Map<string, NamespaceGroup>) {
	return buildFlowProvider(groups).tools as Record<
		string,
		{ execute: (input: unknown) => Promise<unknown> }
	>;
}

const SOURCE =
	"export default { async run(event, step, env) { return { ok: true }; } };";

describe("flow.run", () => {
	it("lifts the CLI certification request into owner-only run admission", async () => {
		const { groups, calls } = makeGroups();
		await tools(groups).run!.execute({
			skillId: "skill-1",
			params: { certification: true },
		});
		expect(
			calls.find((call) => call.callable === "cto.run_skill_workflow")?.args,
		).toMatchObject({ skillId: "skill-1", certification: true });
	});
	it("does not infer certification on ordinary runs", async () => {
		const { groups, calls } = makeGroups();
		await tools(groups).run!.execute({ skillId: "skill-1", params: {} });
		expect(
			calls.find((call) => call.callable === "cto.run_skill_workflow")?.args,
		).not.toHaveProperty("certification");
	});
	it("refuses malformed certification and source-only certification", async () => {
		for (const input of [
			{ skillId: "skill-1", params: { certification: "true" } },
			{ source: SOURCE, params: { certification: true } },
		]) {
			const { groups, calls } = makeGroups();
			await expect(tools(groups).run!.execute(input)).rejects.toThrow(
				/certification|Certification/,
			);
			expect(calls).toEqual([]);
		}
	});
	it("checks caller runner authorization before recording a source draft", async () => {
		const { groups, calls } = makeGroups();
		const provider = buildFlowProvider(groups, (namespace) => {
			if (namespace === "cto") throw new Error("runner not authorized");
		});
		const run = (
			provider.tools as Record<
				string,
				{ execute: (input: unknown) => Promise<unknown> }
			>
		).run!;
		await expect(run.execute({ source: SOURCE })).rejects.toThrow(
			"runner not authorized",
		);
		expect(calls).toEqual([]);
	});

	it("rejects missing runners and invalid params before recording any draft", async () => {
		for (const input of [
			{ source: SOURCE, tediSlug: "missing" },
			{ source: SOURCE, params: { __tedixWorkspaceContext: [] } },
			{ source: SOURCE, params: "invalid" },
		]) {
			const { groups, calls } = makeGroups();
			await expect(tools(groups).run!.execute(input)).rejects.toThrow();
			expect(calls).toEqual([]);
		}
	});
	it("checks the mounted runner schema before recording a draft", async () => {
		const { groups, calls } = makeGroups();
		groups.get("cto")!.schemas.run_skill_workflow = {
			description: "run",
			inputSchema: {
				type: "object",
				properties: {
					skillId: { type: "string", format: "uuid" },
					workItemId: { type: "string", format: "uuid" },
				},
				required: ["skillId"],
			},
		};
		await expect(
			tools(groups).run!.execute({ source: SOURCE, workItemId: "invalid" }),
		).rejects.toThrow("runner arguments invalid");
		expect(calls).toEqual([]);
	});

	it("pins bounded workspace references into the durable run params", async () => {
		const { groups, calls } = makeGroups();
		const result = await tools(groups).run!.execute({
			skillId: "skill-1",
			workspaceContext: [
				{
					kind: "file",
					uri: "workspace://ws-1/files/brief.md",
					revision: "sha256:abc",
				},
				{ kind: "resource", uri: "ui://widgets/tedix/brief" },
			],
		});
		const dispatch = calls.find((call) =>
			call.callable.endsWith(".run_skill_workflow"),
		);
		expect(dispatch?.args.params).toEqual({
			__tedixWorkspaceContext: [
				{
					kind: "file",
					uri: "workspace://ws-1/files/brief.md",
					revision: "sha256:abc",
				},
				{ kind: "resource", uri: "ui://widgets/tedix/brief" },
			],
		});
		expect(result).toMatchObject({ workspaceContext: expect.any(Array) });
	});

	it("rejects inline payloads and the reserved context parameter", async () => {
		const { groups } = makeGroups();
		await expect(
			tools(groups).run!.execute({
				skillId: "skill-1",
				workspaceContext: [{ kind: "file", content: "bulk payload" }],
			}),
		).rejects.toThrow("workspaceContext[0] is invalid");
		await expect(
			tools(groups).run!.execute({
				skillId: "skill-1",
				params: { __tedixWorkspaceContext: [] },
			}),
		).rejects.toThrow("is reserved");
	});
	it("records an ephemeral tagged draft and starts it in one call", async () => {
		const { groups, calls } = makeGroups();
		const result = (await tools(groups).run!.execute({
			source: SOURCE,
			name: "sweep",
			workItemId: "5eed0033-0000-4000-8000-000000000033",
			capabilities: { mcp: { app_config: ["list_app_tools"] } },
		})) as Record<string, unknown>;
		expect(result).toMatchObject({
			skillId: "skill-1",
			runId: "run-1",
			status: "queued",
			workItemId: "5eed0033-0000-4000-8000-000000000033",
		});
		const record = calls.find((c) => c.callable === "skills.record_skills")!;
		// Ephemeral by construction, and part of the adoption cohort the CLI
		// stamps — gateway and CLI usage stay one queryable population.
		expect(record.args.lifecycleState).toBe("draft");
		expect(record.args.tags).toEqual(["flow-ephemeral"]);
		expect(record.args.validate).toBe("error");
		// The manifest must survive into frontmatter — JSON is valid YAML, and
		// the platform validator stays the single authority on its shape.
		expect(String(record.args.content)).toContain(
			'capabilities: {"mcp":{"app_config":["list_app_tools"]}}',
		);
		const run = calls.find((c) => c.callable === "cto.run_skill_workflow")!;
		expect(run.args.skillId).toBe("skill-1");
		expect(run.args.workItemId).toBe("5eed0033-0000-4000-8000-000000000033");
		// Destructive-governed run path: stateless callers authorize explicitly.
		expect(run.args.confirmDestructive).toBe(true);
		expect(String(run.args.reason)).toContain("sweep");
	});

	it("keeps frontmatter valid YAML when name/description hold colons, quotes, newlines", async () => {
		const { parseSkillFrontmatter } =
			await import("@tedix/api-contract/utils/skill-manifest");
		const description = 'Sweep: count "tools"\nsecond line # not a comment';
		const name = "sweep: v2";
		const { groups, calls } = makeGroups();
		await tools(groups).run!.execute({
			source: SOURCE,
			name,
			description,
			capabilities: { mcp: { app_config: ["list_app_tools"] } },
		});
		const record = calls.find((c) => c.callable === "skills.record_skills")!;
		const frontmatter = parseSkillFrontmatter(String(record.args.content));
		expect(frontmatter).toMatchObject({
			name,
			description,
			capabilities: { mcp: { app_config: ["list_app_tools"] } },
		});
	});

	it("routes through the tedi named by tediSlug and rejects garbage slugs", async () => {
		const { groups, calls } = makeGroups();
		await tools(groups).run!.execute({ source: SOURCE, tediSlug: "cto" });
		expect(calls.some((c) => c.callable === "cto.run_skill_workflow")).toBe(
			true,
		);
		await expect(
			tools(groups).run!.execute({ source: SOURCE, tediSlug: "../evil" }),
		).rejects.toThrow(/invalid tediSlug/);
	});

	it("preserves a caller-supplied SKILL.md manifest verbatim", async () => {
		const { groups, calls } = makeGroups();
		const skillDoc = `---\nname: sweep\ncapabilities:\n  mcp:\n    app_config: [list_app_tools]\n---\n`;
		await tools(groups).run!.execute({
			source: SOURCE,
			name: "sweep",
			skillDoc,
		});
		const record = calls.find(
			(call) => call.callable === "skills.record_skills",
		)!;
		expect(record.args.content).toBe(skillDoc);
	});

	it("uses the sole mounted workflow tedi when cto is absent", async () => {
		const { groups, calls } = makeGroups();
		groups.set("operator", groups.get("cto")!);
		groups.delete("cto");
		const result = (await tools(groups).run!.execute({
			skillId: "skill-existing",
		})) as Record<string, unknown>;
		expect(result.tediSlug).toBe("operator");
		expect(
			calls.some((call) => call.callable === "cto.run_skill_workflow"),
		).toBe(true);
	});

	it("requires tediSlug when several non-cto workflow tedis are mounted", async () => {
		const { groups } = makeGroups();
		const tedi = groups.get("cto")!;
		groups.delete("cto");
		groups.set("operator", tedi);
		groups.set("reviewer", tedi);
		await expect(
			tools(groups).run!.execute({ skillId: "skill-existing" }),
		).rejects.toThrow(/multiple tedi namespaces/);
	});

	it("throws on error-shaped RESULT values instead of returning a phantom id", async () => {
		// oRPC contract errors cross Code Mode as values, not throws — a failed
		// record must never be mistaken for a recorded skill.
		const { groups } = makeGroups({
			record: async () => ({
				defined: true,
				code: "BAD_REQUEST",
				status: 400,
				message: "no manifest",
			}),
		});
		await expect(
			tools(groups).run!.execute({ source: SOURCE }),
		).rejects.toThrow(/skills.record_skills failed/);
	});

	it("fails with a mount hint when the needed namespaces are absent", async () => {
		const provider = buildFlowProvider(new Map());
		const run = (
			provider.tools as Record<
				string,
				{ execute: (i: unknown) => Promise<unknown> }
			>
		).run!;
		await expect(run.execute({ source: SOURCE })).rejects.toThrow(
			/mounted on this gateway/,
		);
	});

	it("flow.status proposes promotion after three completed runs of a draft", async () => {
		const done = { status: "completed", skillId: "skill-1" };
		const three = { runs: [{}, {}, {}] };
		const { groups, calls } = makeGroups({
			status: async () => done,
			list: async () => three,
		});
		const result = (await tools(groups).status!.execute({
			runId: "run-1",
		})) as Record<string, unknown>;
		expect(result.promotion).toMatchObject({
			propose: true,
			skillId: "skill-1",
			successfulRuns: 3,
		});
		expect(
			calls.find((c) => c.callable === "cto.list_skill_workflow_history")?.args,
		).toMatchObject({ skillId: "skill-1", skillTag: "flow-ephemeral" });
		const fewer = makeGroups({
			status: async () => done,
			list: async () => ({ runs: [{}] }),
		});
		expect(
			(await tools(fewer.groups).status!.execute({ runId: "run-1" })) as object,
		).not.toHaveProperty("promotion");
	});

	it("flow.promote asks owners through the tedi tool and keeps refusals plain", async () => {
		const withPromote = (result: unknown) => {
			const made = makeGroups();
			made.groups.get("cto")!.fns.request_skill_draft_promotion = async (
				args: Record<string, unknown>,
			) => {
				made.calls.push({
					callable: "cto.request_skill_draft_promotion",
					args,
				});
				return result;
			};
			return made;
		};
		const { groups, calls } = withPromote({
			approvalRequestId: "approval-1",
			created: true,
		});
		await expect(
			tools(groups).promote!.execute({ skillId: " skill-1 " }),
		).resolves.toMatchObject({ approvalRequestId: "approval-1" });
		expect(
			calls.find((c) => c.callable === "cto.request_skill_draft_promotion")
				?.args,
		).toEqual({ skillId: "skill-1" });
		const refused = withPromote({
			defined: true,
			code: "BAD_REQUEST",
			status: 400,
			message: "This flow has completed 1 of the 3 runs needed",
		});
		await expect(
			tools(refused.groups).promote!.execute({ skillId: "skill-1" }),
		).rejects.toThrow(/completed 1 of the 3 runs/);
	});

	it("reruns an existing skill via skillId without recording", async () => {
		const { groups, calls } = makeGroups();
		const result = (await tools(groups).run!.execute({
			skillId: "skill-existing",
		})) as Record<string, unknown>;
		expect(result).toMatchObject({ skillId: "skill-existing", runId: "run-1" });
		expect(calls.some((c) => c.callable === "skills.record_skills")).toBe(
			false,
		);
	});

	it("turns the near-duplicate refusal into the skillId rerun path", async () => {
		// A retry is a near-dupe of itself by definition, but silently mutating
		// the 90%-similar skill the gate names could hit a real library asset —
		// so the refusal becomes actionable guidance instead.
		const { groups } = makeGroups({
			record: async () => ({
				ok: false,
				error:
					'CONFLICT: Refusing to create a near-duplicate skill: an existing skill has an equivalent title ("x", x). Prefer modifying it: improve_skills({ id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", ... }).',
			}),
		});
		await expect(
			tools(groups).run!.execute({ source: SOURCE }),
		).rejects.toThrow(
			/flow\.run\(\{ skillId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"/,
		);
	});

	it("requires source", async () => {
		const { groups } = makeGroups();
		await expect(tools(groups).run!.execute({})).rejects.toThrow(
			/requires `source`.*`skillId`.*or `name`/,
		);
	});
});

describe("flow.save", () => {
	it("records a code-saved draft without running it", async () => {
		const { groups, calls } = makeGroups({
			record: async () => ({ entry: { id: "skill-1", revision: 1 } }),
		});
		const result = await tools(groups).save!.execute({
			source: SOURCE,
			name: "weekly sweep",
			capabilities: { mcp: { app_config: ["list_app_tools"] } },
		});
		expect(result).toEqual({ skillId: "skill-1", revision: 1 });
		expect(calls.map((call) => call.callable)).toEqual([
			"skills.record_skills",
		]);
		expect(calls[0]!.args).toMatchObject({
			title: "weekly sweep",
			tags: ["code-saved"],
			lifecycleState: "draft",
			validate: "error",
			files: { "scripts/workflow.ts": SOURCE },
		});
	});

	it("stores an inputs schema with the draft", async () => {
		const { groups, calls } = makeGroups();
		await tools(groups).save!.execute({
			source: SOURCE,
			name: "daily digest",
			inputs: DAY_INPUTS,
		});
		expect(calls[0]!.args).toMatchObject({ inputSchema: DAY_INPUTS });
	});

	it("refuses a missing name, a non-workflow source or non-object inputs before recording", async () => {
		for (const input of [
			{ source: SOURCE },
			{ source: SOURCE, name: "  " },
			{ source: "async () => gmail.send({})", name: "mail" },
			{ source: SOURCE, name: "mail", inputs: { type: "string" } },
		]) {
			const { groups, calls } = makeGroups();
			await expect(tools(groups).save!.execute(input)).rejects.toThrow(
				/flow\.save requires/,
			);
			expect(calls).toEqual([]);
		}
	});
});

const DAY_INPUTS = {
	type: "object",
	properties: {
		day: { type: "string" },
		limit: { type: "number", default: 5 },
	},
	required: ["day"],
};

/** A skills library holding saved flows and one ordinary skill. */
function savedFlowGroups(
	options: {
		archive?: (args: Record<string, unknown>) => Promise<unknown>;
		run?: (args: Record<string, unknown>) => Promise<unknown>;
	} = {},
) {
	const entries = [
		{
			id: "flow-1",
			title: "Daily Digest",
			slug: "daily-digest",
			tags: ["code-saved"],
			revision: 1,
			lifecycleState: "draft",
			inputSchema: DAY_INPUTS,
		},
		{ id: "skill-2", title: "daily digest", tags: [], inputSchema: null },
		{ id: "flow-3", title: "Weekly sweep", tags: ["code-saved"] },
	];
	const { groups, calls } = makeGroups({ run: options.run });
	const skills = groups.get("skills")!;
	const track =
		(callable: string, impl: (args: Record<string, unknown>) => unknown) =>
		async (args: Record<string, unknown>) => {
			calls.push({ callable, args });
			return impl(args);
		};
	// The summary listing nulls inputSchema, like the live handler.
	skills.fns.list_skills_by_org = track("skills.list_skills_by_org", () => ({
		entries: entries.map((entry) => ({ ...entry, inputSchema: null })),
		total: entries.length,
	}));
	skills.fns.get_skills = track("skills.get_skills", (args) => ({
		entry: entries.find((entry) => entry.id === args.id) ?? null,
		usedBy: [],
	}));
	skills.fns.archive_skill = track(
		"skills.archive_skill",
		options.archive ??
			(() => ({ entry: { id: "flow-1", lifecycleState: "archived" } })),
	);
	return { groups, calls };
}

describe("saved flows", () => {
	it("lists only saved flows, each with its inputs schema", async () => {
		const { groups } = savedFlowGroups();
		const result = (await tools(groups).saved!.execute({})) as {
			flows: Array<{ skillId: string; inputs: unknown }>;
			truncated: boolean;
		};
		expect(result.truncated).toBe(false);
		expect(
			result.flows.map((flow) => [flow.skillId, flow.inputs ?? null]),
		).toEqual([
			["flow-1", DAY_INPUTS],
			["flow-3", null],
		]);
	});

	it("runs a saved flow by name with params checked against its inputs", async () => {
		const { groups, calls } = savedFlowGroups();
		await expect(
			tools(groups).run!.execute({
				name: "daily digest",
				params: { day: "mon" },
			}),
		).resolves.toMatchObject({ skillId: "flow-1", runId: "run-1" });
		expect(
			calls.find((call) => call.callable === "cto.run_skill_workflow")?.args,
		).toMatchObject({
			skillId: "flow-1",
			params: { day: "mon", limit: 5 },
			reason: 'flow.run: saved flow "daily digest"',
		});
		expect(calls.map((call) => call.callable)).not.toContain(
			"skills.record_skills",
		);
	});

	it("refuses params that miss the inputs, and unknown names, before starting anything", async () => {
		for (const [input, message] of [
			[{ name: "Daily Digest", params: {} }, /do not match the inputs.*day/],
			[{ name: "nightly" }, /no saved flow named "nightly"/],
		] as const) {
			const { groups, calls } = savedFlowGroups();
			await expect(tools(groups).run!.execute(input)).rejects.toThrow(message);
			expect(calls.map((call) => call.callable)).not.toContain(
				"cto.run_skill_workflow",
			);
		}
	});

	it("passes a refused run back as one plain sentence", async () => {
		const { groups } = savedFlowGroups({
			run: async () => ({
				defined: true,
				code: "FORBIDDEN",
				status: 403,
				message:
					"Draft workflows require a certification run by an organization owner or admin",
			}),
		});
		await expect(
			tools(groups).run!.execute({ name: "Weekly sweep" }),
		).rejects.toThrow(
			"flow.run refused: Draft workflows require a certification run by an organization owner or admin",
		);
	});

	it("removes a saved flow by archiving it", async () => {
		const { groups, calls } = savedFlowGroups();
		await expect(
			tools(groups).remove!.execute({ name: "daily-digest" }),
		).resolves.toEqual({
			skillId: "flow-1",
			name: "Daily Digest",
			removed: true,
			lifecycleState: "archived",
		});
		expect(calls.at(-1)).toEqual({
			callable: "skills.archive_skill",
			args: { id: "flow-1" },
		});
	});

	it("refuses removal by a caller without access, and never archives an ordinary skill", async () => {
		const forbidden = savedFlowGroups({
			archive: async () => ({
				defined: true,
				code: "FORBIDDEN",
				status: 403,
				message:
					"Archiving a skill requires a current active organization owner or admin membership",
			}),
		});
		await expect(
			tools(forbidden.groups).remove!.execute({ name: "Weekly sweep" }),
		).rejects.toThrow(
			"flow.remove refused: Archiving a skill requires a current active organization owner or admin membership",
		);

		const { groups, calls } = savedFlowGroups();
		await expect(
			tools(groups).remove!.execute({ skillId: "skill-2" }),
		).rejects.toThrow(/skill-2 is not a saved flow/);
		expect(calls.map((call) => call.callable)).not.toContain(
			"skills.archive_skill",
		);
	});

	it("checks the caller's skills access before reading the library", async () => {
		const { groups, calls } = savedFlowGroups();
		const flow = buildFlowProvider(groups, (namespace, tool) => {
			if (namespace === "skills")
				throw new Error(`Insufficient scope for skills.${tool}`);
		}).tools as Record<
			string,
			{ execute: (input: unknown) => Promise<unknown> }
		>;
		await expect(flow.saved!.execute({})).rejects.toThrow(
			/Insufficient scope for skills.list_skills_by_org/,
		);
		await expect(
			flow.remove!.execute({ name: "Weekly sweep" }),
		).rejects.toThrow(/Insufficient scope for skills.archive_skill/);
		expect(calls).toEqual([]);
	});
});

const WORK_ITEM_ID = "de8da3ab-2755-4c57-a351-9bb50e09abbc";

describe("flow.watch", () => {
	it("refuses a check outside the watch manifest, or below the caps, before anything starts", async () => {
		const { groups, calls } = makeGroups();
		const watch = tools(groups).watch!;
		const valid = {
			check: {
				callable: "work.item_status",
				args: { workItemId: WORK_ITEM_ID },
			},
			until: { path: "disposition", in: ["completed"] },
			every: "15 s",
		};
		await expect(
			watch.execute({
				...valid,
				check: {
					callable: "tedix_unified_tedix.get_work_items_by_id",
					args: { id: WORK_ITEM_ID },
				},
			}),
		).rejects.toThrow(/cannot run .*supported checks are work\.item_status/);
		await expect(watch.execute({ ...valid, every: 5 })).rejects.toThrow(
			/at least 15 seconds/,
		);
		await expect(watch.execute({ ...valid, maxChecks: 101 })).rejects.toThrow(
			/maxChecks/,
		);
		await expect(
			watch.execute({ ...valid, until: { path: "disposition" } }),
		).rejects.toThrow(/exactly one of in, eq or gte/);
		expect(calls).toEqual([]);

		await expect(watch.execute({ ...valid, maxChecks: 4 })).resolves.toEqual({
			runId: "watch-run-1",
			status: "queued",
			tediSlug: "cto",
		});
		expect(calls).toEqual([
			{
				callable: "cto.start_work_item_watch",
				args: { watch: { ...valid, maxChecks: 4 } },
			},
		]);
	});

	it("returns the task handle recorded for the started watch", async () => {
		const { groups } = makeGroups();
		const registered: string[] = [];
		const provider = buildFlowProvider(
			groups,
			() => {},
			async (runId) => {
				registered.push(runId);
				return `generic-flow-watch-${runId}`;
			},
		);
		const watch = (
			provider.tools as Record<
				string,
				{ execute: (input: unknown) => Promise<unknown> }
			>
		).watch!;
		await expect(
			watch.execute({
				check: {
					callable: "work.item_status",
					args: { workItemId: WORK_ITEM_ID },
				},
				until: { path: "disposition", in: ["completed"] },
				every: "15 s",
			}),
		).resolves.toMatchObject({
			runId: "watch-run-1",
			taskId: "generic-flow-watch-watch-run-1",
		});
		expect(registered).toEqual(["watch-run-1"]);
	});

	it("watches, polls and cancels through an organization admin surface", async () => {
		const calls: Array<{ callable: string; args: Record<string, unknown> }> =
			[];
		const track =
			(callable: string, result: unknown) =>
			async (args: Record<string, unknown>) => {
				calls.push({ callable, args });
				return result;
			};
		const groups = new Map<string, NamespaceGroup>([
			[
				"tedix_unified_tedix",
				{
					fns: {
						start_work_item_watch: track("start", {
							runId: "r1",
							status: "queued",
						}),
						run_workflow_status: track("status", { status: "running" }),
						run_workflow_cancel: track("cancel", {
							runId: "r1",
							status: "canceled",
						}),
					},
					schemas: {},
				},
			],
			[
				"acme_unified_tedix",
				{ fns: { start_work_item_watch: track("other", {}) }, schemas: {} },
			],
		]);
		const flow = tools(groups);
		const watch = {
			check: {
				callable: "work.item_status",
				args: { workItemId: WORK_ITEM_ID },
			},
			until: { path: "disposition", eq: "accepted" },
			every: 15,
		};
		// Several organizations' surfaces: the caller must name one.
		await expect(flow.watch!.execute(watch)).rejects.toThrow(/pass tediSlug/);
		const tediSlug = "tedix_unified_tedix";
		await expect(
			flow.watch!.execute({ ...watch, tediSlug }),
		).resolves.toMatchObject({
			runId: "r1",
			tediSlug,
		});
		await flow.status!.execute({ runId: "r1", tediSlug });
		await flow.cancel!.execute({ runId: "r1", tediSlug });
		// No tediId is sent: the server picks the organization's run executor.
		expect(calls.map((call) => call.callable)).toEqual([
			"start",
			"status",
			"cancel",
		]);
		expect(calls[0]!.args).toEqual({ watch });
		expect(calls[2]!.args).toMatchObject({
			runId: "r1",
			confirmDestructive: true,
		});
	});
});

describe("flow.status", () => {
	it("returns the bounded projection so a poll stays small by construction", async () => {
		const { groups } = makeGroups();
		const status = (await tools(groups).status!.execute({
			runId: "run-1",
		})) as Record<string, unknown>;
		// Same contract as the CLI projection: the run's own `result` field maps
		// to `output` and can never eat the envelope.
		expect(status).toEqual({
			status: "completed",
			skillId: "11111111-1111-4111-8111-111111111111",
			skillRevision: 3,
			workItemId: null,
			output: { count: 3 },
			error: null,
			durationMs: 1200,
		});
	});
});

describe("flow.list", () => {
	it("lists recent runs through the selected workflow tedi", async () => {
		const { groups, calls } = makeGroups({
			list: async () => ({ runs: [{ runId: "run-1" }] }),
		});
		const result = await tools(groups).list!.execute({ limit: 3 });
		expect(result).toEqual({ runs: [{ runId: "run-1" }] });
		expect(calls.at(-1)).toEqual({
			callable: "cto.list_skill_workflow_history",
			args: { limit: 3, skillTag: "flow-ephemeral" },
		});
	});
});

describe("flow.tools", () => {
	it("returns the exact selected tedi inventory and a copyable manifest", async () => {
		const { groups } = makeGroups();
		const result = (await tools(groups).tools!.execute({})) as Record<
			string,
			unknown
		>;
		expect(result).toEqual({
			tediSlug: "cto",
			namespace: "tedi",
			methods: [
				"get_skill_workflow_status",
				"inspect_skill_workflow_run",
				"list_skill_workflow_history",
				"run_skill_workflow",
				"start_work_item_watch",
			],
			manifest: {
				mcp: {
					tedi: [
						"get_skill_workflow_status",
						"inspect_skill_workflow_run",
						"list_skill_workflow_history",
						"run_skill_workflow",
						"start_work_item_watch",
					],
				},
			},
		});
	});
});

describe("flow.inspect", () => {
	it("prefers platform skills when a workflow tedi also mounts inspect", async () => {
		const { groups, calls } = makeGroups();
		groups.get("skills")!.fns.inspect_skill_workflow_run = async (args) => {
			calls.push({ callable: "skills.inspect_skill_workflow_run", args });
			return { steps: [{ id: "platform-step" }] };
		};

		await expect(
			tools(groups).inspect!.execute({ runId: "run-1" }),
		).resolves.toEqual({ steps: [{ id: "platform-step" }] });
		expect(calls).toEqual([
			{
				callable: "skills.inspect_skill_workflow_run",
				args: { runId: "run-1" },
			},
		]);

		await tools(groups).inspect!.execute({
			runId: "run-1",
			tediSlug: "cto",
		});
		expect(calls.at(-1)).toEqual({
			callable: "cto.inspect_skill_workflow_run",
			args: { runId: "run-1" },
		});
	});

	it("keeps the missing workflow namespace error", async () => {
		await expect(
			tools(new Map()).inspect!.execute({ runId: "run-1" }),
		).rejects.toThrow(
			"flow.* needs a tedi namespace with inspect_skill_workflow_run, but none is mounted on this gateway",
		);
	});

	it("returns the complete evidence view through the selected tedi", async () => {
		const { groups, calls } = makeGroups({
			inspect: async () => ({ steps: [{ id: "step-1" }] }),
		});
		await expect(
			tools(groups).inspect!.execute({ runId: "run-1" }),
		).resolves.toEqual({ steps: [{ id: "step-1" }] });
		expect(calls.at(-1)).toEqual({
			callable: "cto.inspect_skill_workflow_run",
			args: { runId: "run-1" },
		});
	});
});
