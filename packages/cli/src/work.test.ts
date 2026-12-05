import { fileDiscoveryCache, type DiscoveryCache } from "./discovery-cache";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import {
	fileNativeBootstrapCache,
	NATIVE_DESCRIPTOR_CACHE_TTL_MS,
} from "./native-bootstrap-cache";
import type {
	NativeBootstrapCache,
	NativeBootstrapEntry,
} from "./native-bootstrap-cache";
import { withCompletionEvidence } from "@tedix/api-contract/schemas/execution-evidence";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDelegations } from "./delegation-ledger";
import { TedixHomeClient, type TedixHomeClientOptions } from "./home-client";
import { createLaneHeartbeat } from "./lane-heartbeat";
import { fileGatewayCooldown } from "./gateway-cooldown";
import { parseOptions } from "./options";
import type { WorkAttemptKey, WorkAttemptStore } from "./work-attempt-store";
import { callConfiguredNativeTool, boardErrorFromValue } from "./work-native";
import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import { RecordAgentDecisionInputSchema } from "@tedix/api-contract/schemas/agent-decisions";
import type { ZodType } from "zod";
import {
	attemptSessionLabel,
	contextBriefJson,
	filterEvidenceRows,
	principalLabel,
	renderContextBrief,
	renderWorkAttemptsTable,
	renderWorkEventsTable,
	renderWorkEvidenceTable,
	renderWorkItemsTable,
} from "./work-render";
import { expiresToIso } from "./work-queries";
import { resolveAgentSession, WORK_EXIT_FAIL } from "./work-identity";
import {
	runWork,
	type WorkContext,
	type WorkOptions,
	workUsage,
	workVerbNames,
} from "./work";
import {
	buildAcceptanceContract,
	resolveSettlementCommits,
} from "./work-lifecycle";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import { setProcessTableReader } from "./host-ancestry";

const previousConfigDir = process.env.TEDIX_CONFIG_DIR;
const previousLaneAgentStore = process.env.TEDIX_LANE_AGENT_STORE;
let testConfigDir: string;

// Fictional sessions must not read the operator's credential/session store.
beforeAll(() => {
	testConfigDir = mkdtempSync(join(tmpdir(), "tedix-work-config-"));
	process.env.TEDIX_CONFIG_DIR = testConfigDir;
	// A dispatcher lane exports its own store, which would win over
	// TEDIX_CONFIG_DIR and leak real sessions into these tests.
	delete process.env.TEDIX_LANE_AGENT_STORE;
});
afterAll(() => {
	if (previousConfigDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
	else process.env.TEDIX_CONFIG_DIR = previousConfigDir;
	if (previousLaneAgentStore === undefined)
		delete process.env.TEDIX_LANE_AGENT_STORE;
	else process.env.TEDIX_LANE_AGENT_STORE = previousLaneAgentStore;
	rmSync(testConfigDir, { recursive: true, force: true });
});

const ITEM = "11111111-1111-4111-8111-111111111111";
const ATTEMPT = "22222222-2222-4222-8222-222222222222";

const CLI_TASK_CONTRACT = {
	version: 2,
	goal: "Ship the child",
	successCriterion: [{ path: ["done"], equals: true }],
	budget: { maxTokens: 100, maxCostUsd: 0.01 },
	remainingDepth: 0,
	errorAllowance: 0,
	returnFormat: {
		type: "object",
		properties: { done: { type: "boolean" } },
		required: ["done"],
		additionalProperties: false,
	},
	deadline: "2027-01-01T00:00:00.000Z",
};
const TEST_ORG = "99999999-9999-4999-8999-999999999999";
const TEST_ENDPOINTS: Record<string, string> = {
	triage_agent_turn: "agentTurnTriage/triage",
	record_agent_decision: "decisionGraph/recordAgentDecision",
	choose_work_tool: "agentTurnTriage/chooseTool",
	label_agent_reply: "agentTurnTriage/labelReply",
	request_agent_reply_draft: "agentTurnTriage/requestReplyDraft",
	report_work_agent_session_status: "workAgentSessions/report",
	report_dispatcher_health: "dispatcherHealth/report",
	list_dispatcher_health: "dispatcherHealth/list",
	get_runner_rules: "dispatcherHealth/getRunnerRules",
	get_skills_for_mcp: "skills/getForMcp",
	get_runner_policy: "dispatcherHealth/getRunnerPolicy",
	list_runner_policy_revisions: "dispatcherHealth/listRunnerPolicyRevisions",
	set_runner_policy: "dispatcherHealth/setRunnerPolicy",
	list_work_item_cli_rows: "workItems/listCliProjection",
	accept_work_item: "workItems/accept",
	add_comment: "workItems/addComment",
	attach_work_case_item: "workItems/attachCaseWorkItem",
	authorize_owned_channel: "workItems/authorizeOwnedChannel",
	authorize_personal_cli_release: "workItems/authorizePersonalCliRelease",
	cancel_work_interaction: "workInteractions/cancel",
	cancel_work_items: "workItems/cancel",
	complete_work_item: "workItems/complete",
	decide_escalated_work_review: "workItems/decideEscalatedReview",
	create_work_case: "workItems/createCase",
	ack_work_interaction_delivery: "workInteractions/ackDelivery",
	record_reply_draft_delivery: "workInteractions/recordDraftDelivery",
	create_work_interaction: "workInteractions/create",
	create_work_items: "workItems/create",
	decide_work_approval: "workApprovals/decide",
	get_work_admission_specification: "workItems/getAdmissionSpecification",
	get_work_case: "workItems/getCase",
	get_work_fleet_control_tower: "workFleet/getControlTower",
	get_work_interaction: "workInteractions/get",
	get_work_item_checkpoint: "workItems/getCheckpointProjection",
	get_work_item_readiness: "workItems/getReadiness",
	match_work_rules: "workItems/matchRules",
	get_work_items_by_id: "workItems/getById",
	grant_work_lane_attempt: "workItems/grantLaneAttempt",
	heartbeat_work_item_attempt: "workItems/heartbeatAttempt",
	list_undelivered_work_interaction_responses:
		"workInteractions/listUndelivered",
	list_ready_work: "workScheduler/listReady",
	list_work_approval_audit: "workApprovals/listAudit",
	list_work_approvals: "workApprovals/listInbox",
	list_work_attempt_cli_rows: "workItems/listAttemptCliProjection",
	list_work_budget_envelopes: "workItems/listBudgetEnvelopes",
	list_work_cases: "workItems/listCases",
	list_work_event_cli_rows: "workItems/listEventCliProjection",
	list_work_evidence_cli_rows: "workItems/listEvidenceCliProjection",
	list_work_interaction_audit: "workInteractions/listAudit",
	list_work_interaction_cli_rows: "workInteractions/listCliInboxProjection",
	list_work_interaction_outbox: "workInteractions/listOutbox",
	list_work_item_attempts: "workItems/listAttempts",
	list_work_item_events: "workItems/listEvents",
	wait_work_items: "workItems/wait",
	list_work_item_evidence: "workItems/listEvidence",
	list_work_items: "workItems/list",
	list_work_resource_pools: "workItems/listResourcePools",
	plan_work_execution_clusters: "workScheduler/planClusters",
	propose_work_approval: "workApprovals/propose",
	put_work_budget_envelope: "workItems/putBudgetEnvelope",
	put_work_resource_pool: "workItems/putResourcePool",
	replace_work_admission_specification:
		"workItems/replaceAdmissionSpecification",
	respond_work_interaction: "workInteractions/respond",
	revoke_owned_channel: "workItems/revokeOwnedChannel",
	settle_work_item_attempt: "workItems/settleAttempt",
	start_work_item_attempt: "workItems/startAttempt",
	submit_work_item_evidence: "workItems/submitEvidence",
	update_work_case: "workItems/updateCase",
	update_work_item_specification: "workItems/updateSpecification",
	set_work_item_parent: "workItems/setParent",
	remove_work_relation: "workItems/removeRelation",
};
function nativeDescriptorFixture(callable: string) {
	const tool = callable.slice(callable.indexOf(".") + 1);
	return {
		name: `configured_${callable.replace(".", "__")}`,
		toolRowId: `row-${tool}`,
		endpoint: TEST_ENDPOINTS[tool] ?? "unknown",
		eligible: true,
		authorized: true,
		schemaFreshness: {
			source: "orpc",
			sourceRef: TEST_ENDPOINTS[tool] ?? "unknown",
			sourceHash: "fixture-hash",
			syncedAt: "2026-10-07T12:00:00Z",
		},
	};
}
function nativeBootstrapFixture() {
	const catalog = (name: string, endpoint: string) => ({
		...nativeDescriptorFixture(name),
		name,
		endpoint,
		schemaFreshness: {
			source: "catalog",
			sourceRef: endpoint,
			sourceHash: "fixture-hash",
			syncedAt: "2026-10-07T12:00:00Z",
		},
	});
	return {
		nativeContext: {
			version: 1,
			surface: "mcp-gateway",
			appId: "fixture-app",
			appSlug: "fixture",
			organizationId: TEST_ORG,
			actor: { authType: "user" },
			nativeTransportAvailable: true,
		},
		nativeCatalog: {
			status: "usable",
			search: catalog("catalog_search", "catalog/search"),
			describe: catalog("catalog_describe", "catalog/describe"),
		},
	};
}

describe("coding-host Work handoff", () => {
	test("previews an accepted item without launching or mutating Work", async () => {
		const { ctx, sources } = makeContext({ host: "codex" }, undefined, () => ({
			workItem: { id: ITEM, disposition: "accepted" },
		}));
		const result = await capture(`handoff ${ITEM}`, ctx);
		expect(result.code).toBe(0);
		const preview = JSON.parse(result.out[0]!);
		expect(preview.command).toContain("codex --no-daemon -C");
		expect(preview.command).toContain(
			"env -u TEDIX_AGENT_SESSION -u TEDIX_EXTERNAL_AGENT",
		);
		expect(preview.command).toContain(`TEDIX_WORK_ITEM_ID=${ITEM}`);
		expect(preview.policy).toBe("unverified");
		expect(preview.authorityChange).toBe(false);
		expect(preview.included).toContain("readiness policy check");
		expect(
			preview.omissions.some((o: string) => o.includes("readiness policy")),
		).toBe(true);
		expect(sources).toHaveLength(3);
		expect(sources[0]).toContain("get_work_items_by_id");
		expect(sources.some((s) => s.includes("get_work_item_readiness"))).toBe(
			true,
		);
		expect(sources.some((s) => s.includes("list_work_attempt_cli_rows"))).toBe(
			true,
		);
	});

	test("policy check refuses a blocked handoff and names the gate", async () => {
		const { ctx } = makeContext(
			{ host: "codex", launch: true },
			undefined,
			(source) =>
				source.includes("get_work_item_readiness")
					? {
							state: "approval_blocked",
							ready: false,
							reasons: [
								{
									code: "approval_blocked",
									detail: "An admission approval is still open",
								},
							],
						}
					: source.includes("list_work_attempt_cli_rows")
						? { data: [] }
						: { workItem: { id: ITEM, disposition: "accepted" } },
		);
		await expect(runWork(`handoff ${ITEM}`, ctx)).rejects.toThrow(
			"approval_blocked",
		);
	});

	test("bounded context shows included sections, omissions and the authority change", async () => {
		const { ctx } = makeContext({ host: "claude" }, undefined, (source) => {
			if (source.includes("get_work_item_readiness"))
				return {
					state: "already_running",
					ready: false,
					reasons: [
						{
							code: "already_running",
							detail: "An active attempt already owns this Work Item",
						},
					],
				};
			if (source.includes("list_work_attempt_cli_rows"))
				return {
					data: [
						{
							id: ATTEMPT,
							attemptNumber: 2,
							runtimeState: "running",
							outcome: null,
							executorType: "external_agent",
							executorId: "executor-1",
							externalSessionKey: "codex:old-session",
							expiresAt: "2026-10-08T00:00:00Z",
							startedAt: "2026-10-07T12:00:00Z",
							heartbeatAt: "2026-10-07T12:30:00Z",
						},
					],
				};
			return {
				workItem: {
					id: ITEM,
					disposition: "accepted",
					title: "Continue the parser",
					description: "Implement the continuation in the new provider.",
					workKind: "coding",
					riskLevel: "high",
					priority: "urgent",
					acceptanceContract: {
						version: 1,
						doneLooksLike: "Handoff resumes work in another provider.",
					},
				},
				comments: [
					{
						eventType: "comment",
						body: "Previous run stopped mid-refactor.",
						createdAt: "2026-10-07T12:00:00Z",
					},
				],
				evidence: [
					{
						claimKey: "verification",
						kind: "test_report",
						disposition: "accepted",
						uri: "tedix://evidence/1",
					},
				],
			};
		});
		ctx.handoffLocalDiff = () => ({
			available: true,
			text: " M src/parser.ts\ndiff --stat HEAD:\n src/parser.ts | 2 +-",
			truncated: false,
		});
		const result = await capture(`handoff ${ITEM}`, ctx);
		expect(result.code).toBe(0);
		const preview = JSON.parse(result.out[0]!);
		expect(preview.policy).toBe("already_running");
		expect(preview.authorityChange).toBe(true);
		expect(preview.liveAttempt.id).toBe(ATTEMPT);
		expect(preview.liveAttempt.session).toBe("codex:old-session");
		expect(preview.command).toContain(`Attempt ${ATTEMPT}`);
		expect(preview.command).toContain("verified executor");
		expect(preview.command).toContain(`tedix work start ${ITEM}`);
		expect(preview.command).toContain("Never resume, heartbeat or settle");
		expect(preview.command).toContain("Done looks like: Handoff resumes work");
		expect(preview.command).toContain("risk=high");
		expect(preview.command).toContain("Previous run stopped mid-refactor");
		expect(preview.command).toContain("src/parser.ts");
		expect(preview.command).toContain("tedix://evidence/1");
		expect(preview.command).toContain("Included context:");
		expect(preview.command).toContain("Omitted:");
		expect(preview.included.join(" ")).toContain("local working-tree diff");
	});

	test("readiness and attempt reads degrade to an explicit omission, not a block", async () => {
		const { ctx } = makeContext({ host: "codex" }, undefined, (source) => {
			if (source.includes("get_work_item_readiness"))
				return { defined: true, code: "NOT_FOUND", status: 404 };
			if (source.includes("list_work_attempt_cli_rows"))
				return { ok: false, error: "projection unavailable" };
			return { workItem: { id: ITEM, disposition: "accepted" } };
		});
		const result = await capture(`handoff ${ITEM}`, ctx);
		expect(result.code).toBe(0);
		const preview = JSON.parse(result.out[0]!);
		expect(preview.policy).toBe("unverified");
		expect(preview.authorityChange).toBe(false);
		expect(preview.omissions.join(" ")).toContain(
			"readiness policy evaluation",
		);
		expect(preview.omissions.join(" ")).toContain("attempt ledger");
	});

	test("launches Codex without the shared daemon for SessionStart", async () => {
		const { ctx } = makeContext(
			{ host: "codex", launch: true },
			undefined,
			() => ({ workItem: { id: ITEM, disposition: "accepted" } }),
		);
		ctx.launchHost = (host, args, env) => {
			expect(host).toBe("codex");
			expect(args.slice(0, 2)).toEqual(["--no-daemon", "-C"]);
			expect(args[2]).toBe(process.cwd());
			expect(args[3]).toContain(`Work Item ${ITEM}`);
			expect(env.TEDIX_PLUGIN_PREFLIGHT).toBe("1");
			expect(env.TEDIX_WORK_ITEM_ID).toBe(ITEM);
			expect(env.TEDIX_AGENT_SESSION).toBeUndefined();
			expect(env.TEDIX_EXTERNAL_AGENT).toBeUndefined();
			return 0;
		};
		expect(await runWork(`handoff ${ITEM}`, ctx)).toBe(0);
	});

	test("launches Claude with fresh context and no inherited executor credential", async () => {
		const { ctx } = makeContext(
			{ host: "claude", launch: true },
			undefined,
			() => ({ workItem: { id: ITEM, disposition: "accepted" } }),
		);
		let launched = false;
		ctx.launchHost = (host, args, env) => {
			launched = true;
			expect(host).toBe("claude");
			expect(args[0]).toContain(`Work Item ${ITEM}`);
			expect(env.TEDIX_PLUGIN_PREFLIGHT).toBe("1");
			expect(env.TEDIX_WORK_ITEM_ID).toBe(ITEM);
			expect(env.TEDIX_AGENT_SESSION).toBeUndefined();
			expect(env.TEDIX_EXTERNAL_AGENT).toBeUndefined();
			expect(env.TEDIX_MCP_BEARER_TOKEN).toBeUndefined();
			expect(env.TEDIX_MCP_API_KEY).toBeUndefined();
			return 0;
		};
		const prior = process.env.TEDIX_EXTERNAL_AGENT;
		process.env.TEDIX_EXTERNAL_AGENT = "parent-principal";
		try {
			expect(await runWork(`handoff ${ITEM}`, ctx)).toBe(0);
		} finally {
			if (prior === undefined) delete process.env.TEDIX_EXTERNAL_AGENT;
			else process.env.TEDIX_EXTERNAL_AGENT = prior;
		}
		expect(launched).toBe(true);
	});

	test("refuses terminal items and flags on other verbs", async () => {
		const terminal = makeContext(
			{ host: "codex", launch: true },
			undefined,
			() => ({ workItem: { id: ITEM, disposition: "completed" } }),
		);
		await expect(runWork(`handoff ${ITEM}`, terminal.ctx)).rejects.toThrow(
			"accepted",
		);
		await expect(runWork(`context ${ITEM}`, terminal.ctx)).rejects.toThrow(
			"only valid",
		);
	});

	test("rejects retired coordination verbs", async () => {
		const { ctx } = makeContext();
		for (const verb of ["neighbours", "who"])
			await expect(runWork(verb, ctx)).rejects.toThrow("Unknown work verb");
	});
});

function makeContext(
	work: WorkOptions = {},
	activeAttempt?: string,
	respond?: (source: string) => unknown,
	settings: { json?: boolean; authSource?: string } = {},
) {
	const sources: string[] = [];
	const attempts = new Map<string, string>();
	const key = (value: WorkAttemptKey) => JSON.stringify(value);
	const attemptStore: WorkAttemptStore = {
		get: (value) => attempts.get(key(value)) ?? null,
		set: (value, attemptId) => attempts.set(key(value), attemptId),
		remove: (value, attemptId) =>
			attempts.get(key(value)) === attemptId && attempts.delete(key(value)),
	};
	const session = "codex:33333333-3333-4333-8333-333333333333";
	const options = { session, ...work };
	if (activeAttempt)
		attemptStore.set(
			{
				workspace: "test",
				actor: options.as ?? "credential",
				agentSession: session,
				workItemId: ITEM,
			},
			activeAttempt,
		);
	const nativeCalls: Array<{
		name: string;
		args: Record<string, unknown>;
		options: unknown;
	}> = [];
	const descriptors = new Map<
		string,
		ReturnType<typeof nativeDescriptorFixture>
	>();
	const invoke = async (
		name: string,
		args: Record<string, unknown>,
		callOptions: unknown,
	) => {
		nativeCalls.push({ name, args, options: callOptions });
		if (name === "get_info") return nativeBootstrapFixture();
		if (name === "catalog_search") {
			const callable = `${args.namespace}.${args.query}`;
			const descriptor = nativeDescriptorFixture(callable);
			descriptors.set(descriptor.name, descriptor);
			return {
				results: [
					{
						callable,
						authorized: true,
						native: descriptor,
						...(args.includeOutputSchema === true ? { outputSchema: {} } : {}),
					},
				],
			};
		}
		if (name === "catalog_describe") {
			const callable = String(args.callable);
			const native = nativeDescriptorFixture(callable);
			return {
				callable,
				authorized: true,
				native,
				schemaFreshness: native.schemaFreshness,
				parameters: { type: "object", additionalProperties: true },
				outputSchema: {},
			};
		}
		const descriptor = descriptors.get(name);
		if (!descriptor) throw new Error(`Unresolved native fixture tool ${name}`);
		const callable = name.slice("configured_".length).replace("__", ".");
		const source = `${callable}(${JSON.stringify(args)})`;
		sources.push(source);
		let result = respond
			? await respond(source)
			: source.includes("start_work_item_attempt") ||
				  source.includes("start_work_attempt")
				? { attempt: { id: ATTEMPT, externalSessionKey: session } }
				: { id: ITEM };
		if (
			callable.endsWith("list_work_item_cli_rows") &&
			!boardErrorFromValue(result) &&
			!(result as Record<string, unknown>)?.__tedix_truncated
		) {
			const page = result as Record<string, unknown>;
			const data = Array.isArray(page?.data) ? page.data : [];
			result = {
				view: args.view,
				data,
				pagination: page?.pagination ?? {
					limit: args.limit,
					offset: args.offset ?? 0,
					total: data.length,
					hasMore: false,
				},
			};
		}
		if (
			callable.endsWith("get_work_item_checkpoint") &&
			(result as Record<string, unknown>)?.workItem
		)
			result = (result as Record<string, unknown>).workItem;
		if (
			callable.endsWith("list_work_event_cli_rows") &&
			(result as Record<string, unknown>)?.data
		) {
			const page = result as Record<string, unknown>;
			result = { events: page.data, nextSequence: page.next ?? null };
		}
		if (result && typeof result === "object" && !boardErrorFromValue(result)) {
			if (callable.endsWith("get_work_item_checkpoint"))
				result = { disposition: "accepted", ...(result as object) };
			if (/list_work_(attempt|evidence)_cli_rows$/.test(callable))
				result = { nextCursor: null, ...(result as object) };
			if (callable.endsWith("list_work_interaction_cli_rows") && !respond)
				result = {
					data: [],
					nextCursor: null,
					hasMore: false,
					observedAt: "2026-10-07T12:00:00Z",
				};
			const page = result as Record<string, unknown>;
			if (
				callable.endsWith("list_work_item_cli_rows") &&
				Array.isArray(page.data)
			)
				page.data = page.data.map((row) => ({
					workKind: "coding",
					disposition: "proposed",
					riskLevel: "low",
					priority: "normal",
					projectId: null,
					createdAt: "2026-10-07T12:00:00Z",
					landedAt: null,
					...(args.view === "board" ? { activeAttempt: null } : {}),
					...(row as object),
				}));
			if (
				callable.endsWith("list_work_evidence_cli_rows") &&
				Array.isArray(page.data)
			)
				page.data = page.data.map((row) => ({
					label: null,
					attemptId: null,
					submittedByType: "user",
					submittedById: "fixture-user",
					submittedAt: "2026-10-07T12:00:00Z",
					reviewedByType: null,
					reviewedById: null,
					reviewedAt: null,
					reviewReason: null,
					...(row as object),
				}));
			if (
				callable.endsWith("list_work_attempt_cli_rows") &&
				Array.isArray(page.data)
			)
				page.data = page.data.map((row) => ({
					externalSessionKey: null,
					expiresAt: null,
					finishedAt: null,
					summary: null,
					...(row as object),
				}));
			if (
				callable.endsWith("list_work_interaction_cli_rows") &&
				Array.isArray(page.data)
			)
				page.data = page.data.map((row) => {
					const r = row as Record<string, unknown>;
					if (!r.request || typeof r.request !== "object") return row;
					const request = r.request as Record<string, unknown>;
					return {
						canCancel: false,
						workItem: null,
						responseCount: 0,
						...r,
						request: {
							subject: "Example request",
							version: 1,
							caseId: null,
							projectId: null,
							kind: "coordination",
							requestedFromType: "user",
							requestedFromId: "fixture-user",
							creatorType: "user",
							creatorId: "fixture-user",
							creatorSessionId: null,
							state: "open",
							requestedAt: "2026-10-07T12:00:00Z",
							dueAt: null,
							expiresAt: null,
							resolvedAt: null,
							...request,
							prompt:
								typeof request.prompt === "string"
									? request.prompt.slice(0, 800)
									: (request.prompt ?? "Example prompt"),
							promptComplete:
								request.promptComplete === true &&
								typeof request.prompt === "string" &&
								request.prompt.length <= 800,
						},
					};
				});
		}
		return result;
	};
	const client = {
		callTool: invoke,
		callToolWithDestructiveApproval: (
			name: string,
			args: Record<string, unknown>,
			_reason: string,
			options: unknown,
		) => invoke(name, args, options),
		getTimeoutMs: () => 60_000,
	} as unknown as TedixHomeClient;
	const ctx: WorkContext = {
		client,
		color: { enabled: false },
		json: settings.json ?? true,
		workspace: "test",
		mcpUrl: "https://tenant.example/mcp",
		organizationId: TEST_ORG,
		authSource: settings.authSource,
		attemptStore,
		cleanupWorktrees: () => [],
		work: options,
	};
	return { ctx, sources, attemptStore, nativeCalls };
}

async function capture(
	args: string,
	ctx: WorkContext,
): Promise<{ code: number; out: string[]; err: string[] }> {
	const out: string[] = [];
	const err: string[] = [];
	const priorLog = console.log;
	const priorError = console.error;
	console.log = (...values: unknown[]) =>
		out.push(values.map(String).join(" "));
	console.error = (...values: unknown[]) =>
		err.push(values.map(String).join(" "));
	try {
		return { code: await runWork(args, ctx), out, err };
	} finally {
		console.log = priorLog;
		console.error = priorError;
	}
}

describe("interaction requester provenance", () => {
	test("stamps the actual harness session while keeping the supplied reason", async () => {
		const { ctx, nativeCalls } = makeContext(
			{
				input: JSON.stringify({
					workItemId: ITEM,
					kind: "question",
					subject: "Owner: setup",
					prompt: "Set up access",
					reason: "Only the owner can grant access",
					requestedFrom: { type: "user", id: "owner" },
					metadata: { source: "setup" },
				}),
			},
			undefined,
			() => ({ id: ITEM }),
		);
		expect((await capture("interaction-create", ctx)).code).toBe(0);
		expect(
			nativeCalls.find((call) => call.name.includes("create_work_interaction"))
				?.args,
		).toMatchObject({
			metadata: {
				source: "setup",
				agentSession: "codex:33333333-3333-4333-8333-333333333333",
				agentHarness: "codex",
			},
		});
	});
});

describe("claim-files command", () => {
	test("rejects invalid paths, extra positional arguments, --input, and impersonation before gateway calls", async () => {
		for (const work of [
			{ paths: ["../a.ts"] },
			{ repoKey: "" },
			{ paths: [] },
			{ input: "{}" },
			{ as: "cto" },
		]) {
			const { ctx, sources } = makeContext({
				repoKey: "tedix",
				paths: ["src/a.ts"],
				...work,
			});
			await expect(runWork(`claim-files ${ITEM}`, ctx)).rejects.toThrow();
			expect(sources).toEqual([]);
		}
		const { ctx, sources } = makeContext({
			repoKey: "tedix",
			paths: ["src/a.ts"],
		});
		await expect(
			runWork(`claim-files ${ITEM} another.ts`, ctx),
		).rejects.toThrow();
		expect(sources).toEqual([]);
		await expect(runWork(`start ${ITEM}`, ctx)).rejects.toThrow("only valid");
	});

	test("uses credential-bound native tools and preserves gateway authority errors", async () => {
		const { ctx, sources } = makeContext(
			{ repoKey: "tedix", paths: ["src/a.ts"] },
			undefined,
			() => ({
				defined: true,
				code: "FORBIDDEN",
				status: 403,
				message: "owner/admin required",
			}),
		);
		const result = await capture(`claim-files ${ITEM}`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			error: { code: "FORBIDDEN", status: 403 },
		});
		expect(sources).toHaveLength(1);
		expect(sources[0]).toContain("work.get_work_admission_specification");
	});

	test("gateway-enriched failures and truncation remain errors before admission parsing", async () => {
		for (const [value, code] of [
			[
				{
					defined: true,
					code: "FORBIDDEN",
					status: 403,
					message: "owner/admin required",
				},
				"FORBIDDEN",
			],
			[{ ok: false, error: "scope denied" }, "GATEWAY_REJECTED"],
			[
				{
					__tedix_truncated: true,
					preview: "{}",
					guidance: "Paginate this result",
				},
				"RESULT_TRUNCATED",
			],
		] as const) {
			const { ctx, sources } = makeContext(
				{ repoKey: "tedix", paths: ["src/a.ts"] },
				undefined,
				() => withCompletionEvidence("get_work_admission_specification", value),
			);
			const result = await capture(`claim-files ${ITEM}`, ctx);
			expect(result.code).toBe(WORK_EXIT_FAIL);
			expect(JSON.parse(result.out[0]!)).toMatchObject({
				error: { code, replacementAttempted: false, createdResourceKeys: [] },
			});
			expect(sources).toHaveLength(1);
		}
	});

	test("human and JSON no-op output distinguish declared requirements from reservations", async () => {
		for (const json of [true, false]) {
			const { ctx, sources } = makeContext(
				{ repoKey: "tedix", paths: ["src/a.ts"] },
				undefined,
				(source) =>
					source.includes("list_work_resource_pools")
						? {
								data: [
									{
										pool: {
											id: ITEM,
											orgId: ITEM,
											resourceKey: "file:tedix:src/a.ts",
											allocationMode: "exclusive",
											capacity: 1,
											ownerRef: null,
											createdAt: "2026-09-19T00:00:00Z",
											updatedAt: null,
											version: 1,
										},
										activeReserved: 0,
										effectiveAvailable: 1,
									},
								],
								nextCursor: null,
							}
						: {
								workItemId: ITEM,
								workItemVersion: 7,
								admissionSpecRevision: "rev-1",
								resources: [
									{ resourceKey: "file:tedix:src/a.ts", quantity: 1 },
								],
								budget: null,
							},
				{ json },
			);
			const result = await capture(`claim-files ${ITEM}`, ctx);
			expect(result.code).toBe(0);
			expect(sources).toHaveLength(2);
			expect(sources[1]).toContain('"resourceKey":"file:tedix:src/a.ts"');
			expect(sources[1]).toContain('"limit":1');
			expect(sources[1]).not.toContain('"cursor"');
			if (json)
				expect(JSON.parse(result.out[0]!)).toMatchObject({
					changed: false,
					reservation: "at_work_start",
				});
			else
				expect(result.out[0]).toContain(
					"Already declared 1 file requirement(s)",
				);
		}
	});
});

describe("canonical work lifecycle", () => {
	test("exports only attempt/evidence lifecycle verbs", () => {
		const verbs = workVerbNames();
		for (const verb of [
			"accept",
			"readiness",
			"start",
			"heartbeat",
			"settle",
			"submit-evidence",
			"evidence",
			"complete",
			"cancel",
		])
			expect(verbs).toContain(verb);
		for (const legacy of [
			"claim",
			"release",
			"review",
			// Retired with the review plane: there is no reviewer to decide a
			// row any more (decisions/minimal-gates-over-pre-proof.md).
			"review-evidence",
			"done",
			"next",
			"plan",
			"authorize-git",
			"repair-git",
		])
			expect(verbs).not.toContain(legacy);
		expect(verbs).toContain("clusters");
	});

	test("watches the original Attempt serially until the bounded horizon", async () => {
		let now = Date.parse("2026-08-28T18:00:00Z");
		const { ctx, sources } = makeContext({ watch: 65 }, ATTEMPT, () => ({
			expiresAt: new Date(now + 90_000).toISOString(),
		}));
		ctx.heartbeatClock = {
			now: () => now,
			wait: async (ms) => {
				now += ms;
			},
		};
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(0);
		expect(sources).toHaveLength(3);
		for (const source of sources) {
			expect(source).toContain("work.heartbeat_work_item_attempt");
			expect(source).toContain(ATTEMPT);
			expect(source).not.toContain("start_work_item_attempt");
		}
	});

	test("watch keeps the admitted Attempt when the local cache changes", async () => {
		let now = 0;
		const { ctx, sources, attemptStore } = makeContext(
			{ watch: 65 },
			ATTEMPT,
			() => ({ expiresAt: new Date(now + 90_000).toISOString() }),
		);
		const key = {
			workspace: "test",
			actor: "credential",
			agentSession: ctx.work.session!,
			workItemId: ITEM,
		};
		ctx.heartbeatClock = {
			now: () => now,
			wait: async (ms) => {
				now += ms;
				attemptStore.set(key, "replacement");
			},
		};
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(0);
		expect(sources).toHaveLength(3);
		for (const source of sources) expect(source).toContain(ATTEMPT);
		expect(attemptStore.get(key)).toBe("replacement");
	});

	test("watch stops on gateway failure without retrying or clearing the fence", async () => {
		const { ctx, sources, attemptStore } = makeContext(
			{ watch: 65 },
			ATTEMPT,
			() => ({
				code: "SERVICE_UNAVAILABLE",
				status: 503,
				message: "unavailable",
			}),
		);
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(WORK_EXIT_FAIL);
		expect(sources).toHaveLength(1);
		expect(
			attemptStore.get({
				workspace: "test",
				actor: "credential",
				agentSession: ctx.work.session!,
				workItemId: ITEM,
			}),
		).toBe(ATTEMPT);
	});

	test("watch requires a future server expiry", async () => {
		for (const value of [
			{},
			{ expiresAt: "invalid" },
			{ expiresAt: "1970-01-01T00:00:00Z" },
		]) {
			const { ctx, sources } = makeContext({ watch: 65 }, ATTEMPT, () => value);
			expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(
				WORK_EXIT_FAIL,
			);
			expect(sources).toHaveLength(1);
		}
	});

	test("watch rejects invalid horizons and unrelated verbs before any call", async () => {
		for (const watch of [0, -1, 3601, 1.5, NaN]) {
			const { ctx, sources } = makeContext({ watch }, ATTEMPT);
			await expect(runWork(`heartbeat ${ITEM}`, ctx)).rejects.toThrow("1–3600");
			expect(sources).toHaveLength(0);
		}
		const { ctx, sources } = makeContext({ watch: 30 }, ATTEMPT);
		await expect(runWork(`start ${ITEM}`, ctx)).rejects.toThrow(
			"only valid with work heartbeat",
		);
		expect(sources).toHaveLength(0);
	});

	test("keeps dispatcher receipts in metadata without replacing the Work or Attempt fence", async () => {
		const { ctx, sources } = makeContext({
			lane: true,
			input: JSON.stringify({ metadata: { dispatchVersion: 2, lane: false } }),
		});
		expect(await runWork(`start ${ITEM}`, ctx)).toBe(0);
		expect(sources[0]).toContain('"dispatchVersion":2');
		expect(sources[0]).toContain('"lane":true');
		expect(sources[0]).toContain(ITEM);
		const invalid = makeContext({
			input: JSON.stringify({ id: "replacement", metadata: {} }),
		});
		await expect(runWork(`start ${ITEM}`, invalid.ctx)).rejects.toThrow(
			"only an object containing metadata",
		);
		expect(invalid.sources).toHaveLength(0);
	});

	test("starts and persists a fenced attempt", async () => {
		const { ctx, sources, attemptStore } = makeContext();
		expect(await runWork(`start ${ITEM}`, ctx)).toBe(0);
		expect(sources[0]).toContain("work.start_work_item_attempt");
		expect(
			attemptStore.get({
				workspace: "test",
				actor: "credential",
				agentSession: ctx.work.session!,
				workItemId: ITEM,
			}),
		).toBe(ATTEMPT);
	});

	test("provisions a worktree only after the server returns an Attempt", async () => {
		const provisioned: unknown[] = [];
		const { ctx, sources } = makeContext({ worktree: true });
		ctx.provisionWorktree = (request) => {
			provisioned.push(request);
			return {
				path: "/tmp/worktree",
				branch: "codex/work-test",
				reused: false,
			};
		};
		expect(await runWork(`start ${ITEM}`, ctx)).toBe(0);
		expect(sources[0]).toContain("work.start_work_item_attempt");
		expect(provisioned).toEqual([
			expect.objectContaining({ workItemId: ITEM, attemptId: ATTEMPT }),
		]);
	});

	test("does not provision when admission fails", async () => {
		const fixture = makeContext({ worktree: true }, undefined, () => ({
			defined: true,
			code: "CONFLICT",
			status: 409,
			message: "busy",
		}));
		fixture.ctx.provisionWorktree = () => {
			throw new Error("must not run");
		};
		expect(await runWork(`start ${ITEM}`, fixture.ctx)).toBe(2);
	});

	test("start preserves admission codes in human and JSON failures", async () => {
		for (const reason of [
			"not_accepted",
			"approval_blocked",
			"budget_blocked",
		]) {
			for (const json of [false, true]) {
				const fixture = makeContext(
					{},
					undefined,
					() => ({
						defined: true,
						code: "CONFLICT",
						status: 409,
						message: "Admission refused",
						data: { rejectionCode: reason },
					}),
					{ json },
				);
				const result = await capture(`start ${ITEM}`, fixture.ctx);
				expect(result.code).toBe(WORK_EXIT_FAIL);
				if (json) {
					expect(JSON.parse(result.out[0]!)).toMatchObject({
						reason,
						message: "Admission refused",
						nextCommands: [
							`tedix work readiness ${ITEM}`,
							`tedix work context ${ITEM}`,
						],
						error: { code: "CONFLICT", reason },
					});
				} else {
					expect(result.err.join("\n")).toContain(`[${reason}]`);
					expect(result.err.join("\n")).toContain(
						`tedix work readiness ${ITEM}`,
					);
				}
			}
		}
	});

	test("thrown native errors retain their admission reason", async () => {
		const { ctx } = makeContext({}, undefined, () => {
			throw Object.assign(new Error("Refused"), {
				code: "CONFLICT",
				data: { rejectionCode: "budget_blocked" },
			});
		});
		const result = await capture(`start ${ITEM}`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			reason: "budget_blocked",
			message: "Refused",
			error: { code: "CONFLICT" },
		});
	});

	test("stale heartbeat prints its server code and recovery commands", async () => {
		for (const json of [false, true]) {
			const { ctx } = makeContext(
				{},
				ATTEMPT,
				() => ({
					code: "STALE_ATTEMPT",
					status: 409,
					message: "Lease expired",
				}),
				{ json },
			);
			const result = await capture(`heartbeat ${ITEM}`, ctx);
			expect(result.code).toBe(WORK_EXIT_FAIL);
			if (json)
				expect(JSON.parse(result.out[0]!)).toMatchObject({
					reason: "STALE_ATTEMPT",
					message: "Lease expired",
					nextCommands: [
						`tedix work context ${ITEM}`,
						`tedix work start ${ITEM}`,
					],
				});
			else {
				expect(result.err.join("\n")).toContain("[STALE_ATTEMPT]");
				expect(result.err.join("\n")).toContain(
					`Next: tedix work start ${ITEM}`,
				);
			}
		}
	});

	test("start without an executor identity names the missing piece and the next command", async () => {
		const session = "codex:33333333-3333-4333-8333-333333333333";
		const dir = mkdtempSync(join(tmpdir(), "tedix-work-identity-"));
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = dir;
		const store = (sessions: string[]) =>
			writeFileSync(
				join(dir, "external-agents.json"),
				JSON.stringify({
					version: 1,
					workspaces: {
						test: {
							organizationId: "org-example",
							principalId: "principal-example",
							key: "local-example",
							displayName: "Example lane",
							apiKeyId: "key-example",
							credentialSource: "proxy",
							scopes: [],
							mcpUrl: "https://mcp.example.test/mcp",
							createdAt: "2026-10-25T00:00:00.000Z",
							sessions: Object.fromEntries(
								sessions.map((key) => [
									key,
									{
										id: "session-example",
										externalSessionKey: key,
										harness: "codex",
										harnessVersion: "1.0.0",
										modelProvider: "example",
										modelId: "example-model",
										modelVersion: "unpinned",
										startedAt: "2026-10-25T00:00:00.000Z",
									},
								]),
							),
						},
					},
				}),
			);
		const start = async () => {
			const fixture = makeContext(
				{},
				undefined,
				() => ({
					defined: true,
					code: "BAD_REQUEST",
					status: 400,
					message:
						"Attempt execution requires a tedi identity or verified external-agent session",
				}),
				{ json: false },
			);
			const { code, err } = await capture(`start ${ITEM}`, fixture.ctx);
			expect(code).toBe(WORK_EXIT_FAIL);
			return err.join("\n");
		};
		try {
			const none = await start();
			expect(none).toContain(
				`No agent identity is set up on workspace "test" for Agent-Session ${session}`,
			);
			expect(none).toContain("tedix agent start --agent-harness-version");
			store([]);
			const unstarted = await start();
			expect(unstarted).toContain(
				`Agent-Session ${session} is not started for principal local-example`,
			);
			expect(unstarted).toContain("tedix agent start --agent-harness-version");
			store([session]);
			const unused = await start();
			expect(unused).toContain(
				`Agent-Session ${session} is already started as principal local-example`,
			);
			expect(unused).toContain(
				`TEDIX_EXTERNAL_AGENT=local-example tedix work start ${ITEM}`,
			);
			expect(unused).not.toContain("tedix agent start --agent-harness-version");
		} finally {
			if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an owner action refused for the external agent names the owner login", async () => {
		// Native transport reports the refusal as text, not a typed code.
		const forbidden = () => ({
			ok: false,
			error:
				"MCP tool error: FORBIDDEN: Work mutation requires an authenticated owner/admin user principal",
		});
		const agent = makeContext({}, undefined, forbidden, {
			json: false,
			authSource: "external-agent:local-agent:session-1",
		});
		const refused = await capture(`complete ${ITEM}`, agent.ctx);
		expect(refused.code).toBe(WORK_EXIT_FAIL);
		expect(refused.err.join("\n")).toContain("env -u TEDIX_EXTERNAL_AGENT");
		const owner = makeContext({}, undefined, forbidden, {
			json: false,
			authSource: "stored-login:user",
		});
		const ownerRefused = await capture(`complete ${ITEM}`, owner.ctx);
		expect(ownerRefused.err.join("\n")).not.toContain("TEDIX_EXTERNAL_AGENT");
	});

	test("checkpoint without selected Work names how to select it", async () => {
		const fixture = makeContext();
		fixture.ctx.resolveContext = () =>
			({ status: "bound" }) as ReturnType<
				NonNullable<typeof fixture.ctx.resolveContext>
			>;
		await expect(runWork("checkpoint", fixture.ctx)).rejects.toThrow(
			"tedix setup agents context select <id>",
		);
	});

	test("rejects worktree flags outside start and requires the opt-in flag", async () => {
		await expect(
			runWork("context", makeContext({ worktree: true }).ctx),
		).rejects.toThrow("only valid with work start");
		await expect(
			runWork("start", makeContext({ worktreeRoot: "/tmp/root" }).ctx),
		).rejects.toThrow("requires --worktree");
	});

	test("persists the server-stamped external session instead of a caller hint", async () => {
		const serverSession = "codex:server-certified-session";
		const { ctx, sources, attemptStore } = makeContext(
			{ session: "codex:stale-caller-hint" },
			undefined,
			(source) =>
				source.includes("start_work_item_attempt")
					? {
							attempt: {
								id: ATTEMPT,
								externalSessionKey: serverSession,
							},
						}
					: { id: ITEM },
		);
		expect(await runWork(`start ${ITEM}`, ctx)).toBe(0);
		expect(
			attemptStore.get({
				workspace: "test",
				actor: "credential",
				agentSession: serverSession,
				workItemId: ITEM,
			}),
		).toBe(ATTEMPT);
		expect(
			attemptStore.get({
				workspace: "test",
				actor: "credential",
				agentSession: "codex:stale-caller-hint",
				workItemId: ITEM,
			}),
		).toBeNull();

		ctx.work.session = serverSession;
		expect(await runWork(`heartbeat ${ITEM}`, ctx)).toBe(0);
		expect(sources.at(-1)).toContain(`"attemptId":"${ATTEMPT}"`);
	});

	test("heartbeats, submits evidence, and settles with the cached fence", async () => {
		const { ctx, sources } = makeContext(
			{
				claimKey: "tests",
				evidenceKind: "test_report",
				evidence: "artifact://tests",
				evidenceMediaType: "application/json",
				evidenceLabel: "CLI tests",
				evidenceMetadata: '{"suite":"cli"}',
				outcome: "succeeded",
			},
			ATTEMPT,
		);
		expect(await runWork(`heartbeat ${ITEM}`, ctx)).toBe(0);
		expect(await runWork(`submit-evidence ${ITEM}`, ctx)).toBe(0);
		expect(await runWork(`settle ${ITEM}`, ctx)).toBe(0);
		expect(sources[0]).toContain("work.heartbeat_work_item_attempt");
		expect(sources[1]).toContain("work.submit_work_item_evidence");
		// The digest flag is gone, not merely unset: demanding one invites a
		// hand-typed sha256.
		expect(sources[1]).not.toContain('"digest"');
		expect(sources[1]).toContain('"mediaType":"application/json"');
		expect(sources[1]).toContain('"label":"CLI tests"');
		expect(sources[1]).toContain('"metadata":{"suite":"cli"');
		expect(sources[2]).toContain("work.settle_work_item_attempt");
		for (const source of sources)
			expect(source).toContain(`"attemptId":"${ATTEMPT}"`);
	});

	test("successful heartbeats refresh held scope and settlement releases it", async () => {
		const expiry = "2030-01-01T00:00:00Z";
		const { ctx } = makeContext({ outcome: "succeeded" }, ATTEMPT, (source) =>
			source.includes("heartbeat_work_item_attempt")
				? { id: ATTEMPT, expiresAt: expiry }
				: { id: ATTEMPT },
		);
		const scopes: unknown[] = [];
		ctx.recordScope = (scope) => scopes.push(scope);
		expect(await runWork(`heartbeat ${ITEM}`, ctx)).toBe(0);
		expect(await runWork(`settle ${ITEM}`, ctx)).toBe(0);
		expect(scopes).toEqual([
			{ workItemId: ITEM, heldUntil: Date.parse(expiry) },
			{ workItemId: ITEM, heldUntil: 0 },
		]);
	});

	for (const verb of ["heartbeat", "settle"]) {
		test(`${verb} preserves the fence after a stale response so the server can revalidate a retry`, async () => {
			let calls = 0;
			const { ctx, sources, attemptStore } = makeContext(
				{ outcome: "succeeded" },
				ATTEMPT,
				() => {
					calls++;
					return calls === 1
						? {
								code: "STALE_ATTEMPT",
								status: 409,
								message: "Attempt is no longer authoritative",
							}
						: { id: ITEM };
				},
			);
			const key = {
				workspace: "test",
				actor: "credential",
				agentSession: ctx.work.session!,
				workItemId: ITEM,
			};
			expect((await capture(`${verb} ${ITEM}`, ctx)).code).toBe(WORK_EXIT_FAIL);
			expect(attemptStore.get(key)).toBe(ATTEMPT);
			expect((await capture(`${verb} ${ITEM}`, ctx)).code).toBe(0);
			expect(sources).toHaveLength(2);
			for (const source of sources)
				expect(source).toContain(`"attemptId":"${ATTEMPT}"`);
			expect(attemptStore.get(key)).toBe(verb === "settle" ? null : ATTEMPT);
		});
	}
	test("repeated stale settlement responses remain failures, never local success", async () => {
		const { ctx, sources } = makeContext(
			{ outcome: "succeeded" },
			ATTEMPT,
			() => ({ code: "STALE_ATTEMPT", status: 409, message: "lease expired" }),
		);
		for (let retry = 0; retry < 2; retry++)
			expect((await capture(`settle ${ITEM}`, ctx)).code).toBe(WORK_EXIT_FAIL);
		expect(sources).toHaveLength(2);
	});

	// Replaces "reviews evidence and completes": the review step it pinned is
	// deliberately removed, so what survives is the claim that still holds —
	// complete is one unconditional board call with no evidence decision in
	// front of it (decisions/minimal-gates-over-pre-proof.md).
	test("completes without a review step in front of it", async () => {
		const { ctx, sources } = makeContext();
		expect(await runWork(`complete ${ITEM}`, ctx)).toBe(0);
		expect(sources).toHaveLength(1);
		expect(sources[0]).toContain("work.complete_work_item");
		expect(sources[0]).not.toContain("review_work_item_evidence");
	});

	test("sends the owner decision and reason for an escalated review", async () => {
		const { ctx, sources } = makeContext({
			reason: "Independent check confirmed the fix.",
		});
		expect(await runWork(`decide-review ${ITEM} close`, ctx)).toBe(0);
		expect(sources).toHaveLength(1);
		expect(sources[0]).toContain("work.decide_escalated_work_review");
		expect(sources[0]).toContain('"action":"close"');
		expect(sources[0]).toContain(
			'"reason":"Independent check confirmed the fix."',
		);
	});

	test("refuses a review-evidence invocation instead of quietly ignoring it", async () => {
		const { ctx, sources } = makeContext();
		await expect(
			runWork(
				`review-evidence ${ITEM} 44444444-4444-4444-8444-444444444444`,
				ctx,
			),
		).rejects.toThrow();
		expect(sources).toHaveLength(0);
	});

	// The evidence LEDGER outlives its reviewer: ~22 in-flight items carry
	// historical work_evidence rows that must stay readable.
	test("still reads the evidence ledger of an in-flight item", async () => {
		const { ctx, sources } = makeContext({}, undefined, () => ({
			data: [
				{
					id: "44444444-4444-4444-8444-444444444444",
					claimKey: "tests",
					kind: "test_report",
					disposition: "accepted",
					uri: "artifact://tests",
				},
			],
		}));
		expect(await runWork(`evidence ${ITEM}`, ctx)).toBe(0);
		expect(sources[0]).toContain("work.list_work_evidence_cli_rows");
	});

	test("cancels obsolete unstarted Work through the curated lifecycle verb", async () => {
		const { ctx, sources } = makeContext({ reason: "Purpose expired" });
		expect(await runWork(`cancel ${ITEM}`, ctx)).toBe(0);
		expect(sources[0]).toContain("work.cancel_work_items");
		expect(sources[0]).toContain('"reason":"Purpose expired"');
	});

	test("moves Work to another project through the specification update", async () => {
		const project = "70000000-0000-4000-8000-000000000002";
		const { ctx, sources } = makeContext({ project });
		expect(await runWork(`move ${ITEM}`, ctx)).toBe(0);
		expect(sources[0]).toContain("work.update_work_item_specification");
		expect(sources[0]).toContain(`"projectId":"${project}"`);
		for (const bad of [undefined, "ACME-CORE"])
			await expect(
				runWork(`move ${ITEM}`, makeContext({ project: bad }).ctx),
			).rejects.toThrow("--project <project UUID>");
		expect(workUsage()).toContain("move <id> --project <id>");
	});

	test("changes parents and removes relations through native Work tools", async () => {
		const parent = makeContext();
		expect(await runWork(`parent ${ITEM} ${ATTEMPT}`, parent.ctx)).toBe(0);
		expect(parent.sources[0]).toContain("work.set_work_item_parent");
		expect(parent.sources[0]).toContain(`"parentWorkItemId":"${ATTEMPT}"`);
		const cleared = makeContext();
		expect(await runWork(`parent ${ITEM} none`, cleared.ctx)).toBe(0);
		expect(cleared.sources[0]).toContain('"parentWorkItemId":null');
		const removed = makeContext({ kind: "blocks" });
		expect(await runWork(`unrelate ${ITEM} ${ATTEMPT}`, removed.ctx)).toBe(0);
		expect(removed.sources[0]).toContain("work.remove_work_relation");
		expect(removed.sources[0]).toContain(
			`"relatedWorkItemId":"${ATTEMPT}","kind":"blocks"`,
		);
	});

	test("sets and clears the start date runners wait for", async () => {
		const set = makeContext();
		expect(await runWork(`not-before ${ITEM} 2026-12-01`, set.ctx)).toBe(0);
		expect(set.sources[0]).toContain("work.update_work_item_specification");
		expect(set.sources[0]).toContain('"startAt":"2026-12-01T00:00:00.000Z"');
		const timed = makeContext();
		await runWork(`not-before ${ITEM} 2026-12-01T09:30:00+01:00`, timed.ctx);
		expect(timed.sources[0]).toContain('"startAt":"2026-12-01T08:30:00.000Z"');
		const cleared = makeContext();
		expect(await runWork(`not-before ${ITEM} clear`, cleared.ctx)).toBe(0);
		expect(cleared.sources[0]).toContain('"startAt":null');
		for (const bad of ["", "soon"])
			await expect(
				runWork(`not-before ${ITEM} ${bad}`, makeContext().ctx),
			).rejects.toThrow("work not-before requires");
		expect(workUsage()).toContain("not-before <id> <time|clear>");
	});

	test("rejects --as for mutations instead of treating a namespace as authority", async () => {
		const { ctx, sources } = makeContext({ as: "research-lead" });
		await expect(runWork(`start ${ITEM}`, ctx)).rejects.toThrow(
			"--as selects a read-only tedi namespace",
		);
		expect(sources).toHaveLength(0);
	});

	test("preserves --as for read-only namespace selection", async () => {
		const { ctx, sources } = makeContext({ as: "research-lead" });
		expect(await runWork("list", ctx)).toBe(0);
		expect(sources[0]).toContain("research_lead.list_work_item_cli_rows");
	});
});

describe("factory control verbs", () => {
	test("guides show and missing structured input before provider calls", async () => {
		const { ctx, sources } = makeContext();
		await expect(runWork(`show ${ITEM}`, ctx)).rejects.toThrow(
			`tedix work context ${ITEM} or tedix work readiness ${ITEM}`,
		);
		await expect(runWork("epic-attach", ctx)).rejects.toThrow(
			"includeParameters:true",
		);
		expect(sources).toEqual([]);
	});

	test("lists epics with open counts across attachment pages", async () => {
		for (const all of [false, true]) {
			const { ctx, sources } = makeContext({ all }, undefined, (source) => {
				if (source.includes("list_work_cases"))
					return {
						data: [
							{
								id: ITEM,
								title: "Release",
								kind: "delivery",
								stage: "executing",
							},
						],
						nextCursor: null,
					};
				if (source.includes("get_work_case"))
					return {
						items: source.includes("itemCursor")
							? {
									data: [{ workItemId: "closed" }, { workItemId: "cancelled" }],
									nextCursor: null,
								}
							: { data: [{ workItemId: "open" }], nextCursor: ATTEMPT },
					};
				return {
					workItem: {
						disposition: source.includes('"open"')
							? "accepted"
							: source.includes('"cancelled"')
								? "cancelled"
								: "completed",
					},
				};
			});
			const result = await capture("epics", ctx);
			expect(result.code).toBe(0);
			expect(JSON.parse(result.out[0]!)).toMatchObject({
				data: [
					{
						title: "Release",
						kind: "delivery",
						stage: "executing",
						openItemCount: 1,
					},
				],
			});
			expect(sources[0]!.includes('"stages"')).toBe(!all);
			expect(
				sources.filter((source) => source.includes("get_work_case")),
			).toHaveLength(2);
		}
	});

	test("rejects removed commands without provider calls", async () => {
		for (const verb of [
			"case-list",
			"case-get",
			"case-create",
			"case-stage",
			"case-close",
			"case-attach",
			"dispatch-list",
			"dispatch-idle-list",
			"dispatch-get",
			"dispatch-attempts",
			"dispatch-events",
			"dispatch-reassign",
			"dispatch-hold",
			"milestone-list",
			"milestone-create",
			"milestone-update",
			"milestone-attach",
			"milestone-dependency-add",
		]) {
			const { ctx, sources } = makeContext({
				input: JSON.stringify({ id: ITEM }),
			});
			expect(workVerbNames()).not.toContain(verb);
			expect(workUsage()).not.toContain(verb);
			await expect(runWork(verb, ctx)).rejects.toThrow(
				`Unknown work verb "${verb}"`,
			);
			expect(sources).toEqual([]);
		}
		expect(workUsage()).not.toContain("milestone");
	});

	test("canonical commands preserve native filters, fences and response shapes", async () => {
		for (const [args, tool, input, expectedInput, response] of [
			[
				"list",
				"list_work_items",
				{ executor: ["tedi"], dispatchReadyOnly: true },
				{
					executor: ["tedi"],
					dispatchReadyOnly: true,
					executorType: "external_agent",
				},
				{ data: [], pagination: { hasMore: false } },
			],
			[
				`get ${ITEM}`,
				"get_work_items_by_id",
				{},
				{ id: ITEM },
				{ workItem: { id: ITEM, version: 2 }, comments: [] },
			],
			[
				`attempts ${ITEM}`,
				"list_work_item_attempts",
				{ limit: 1 },
				{ limit: 1, id: ITEM },
				{
					data: [{ id: ATTEMPT }],
					nextCursor: { id: ATTEMPT, at: "2030-01-01T00:00:00Z" },
				},
			],
			[
				`events ${ITEM}`,
				"list_work_item_events",
				{ afterSequence: 7 },
				{ afterSequence: 7, id: ITEM },
				{ events: [], nextSequence: 8 },
			],
			[
				`edit ${ITEM}`,
				"update_work_item_specification",
				{
					expectedWorkItemVersion: 1,
					laneDispatch: { state: "held", reason: "Needs review" },
				},
				{
					expectedWorkItemVersion: 1,
					laneDispatch: { state: "held", reason: "Needs review" },
					id: ITEM,
				},
				{ id: ITEM, version: 2 },
			],
		] as const) {
			const { ctx, sources } = makeContext(
				{ input: JSON.stringify(input) },
				undefined,
				() => response,
			);
			const result = await capture(args, ctx);
			expect(result.code).toBe(0);
			expect(sources).toHaveLength(1);
			expect(sources[0]).toContain(
				`work.${tool}(${JSON.stringify(expectedInput)})`,
			);
			expect(JSON.parse(result.out[0]!)).toEqual(response);
		}
	});

	test("routes dispatcher health and runner policy through the dispatcher namespace", async () => {
		for (const [verb, callable] of [
			["dispatcher-health-list", "dispatcher.list_dispatcher_health"],
			["dispatcher-health-record", "dispatcher.report_dispatcher_health"],
			["runner-policy-get", "dispatcher.get_runner_policy"],
			["runner-policy-history", "dispatcher.list_runner_policy_revisions"],
			["runner-policy-set", "dispatcher.set_runner_policy"],
		] as const) {
			const { ctx, sources } = makeContext({ input: "{}" });
			expect(await runWork(verb, ctx)).toBe(0);
			expect(sources[0]).toContain(callable);
		}
	});

	test("interaction-respond --no-deliver marks the answer as needing no delivery", async () => {
		const input = {
			expectedRequestVersion: 2,
			responseKind: "answer",
			body: "Status update, not an ask — closed",
			resolvesRequest: true,
			metadata: { source: "tedix-cli" },
		};
		const closed = makeContext({
			input: JSON.stringify(input),
			noDeliver: true,
		});
		expect(await runWork(`interaction-respond ${ITEM}`, closed.ctx)).toBe(0);
		expect(closed.sources[0]).toContain("work.respond_work_interaction");
		expect(closed.sources[0]).toContain(
			'"metadata":{"source":"tedix-cli","delivery":"none"}',
		);
		const plain = makeContext({ input: JSON.stringify(input) });
		expect(await runWork(`interaction-respond ${ITEM}`, plain.ctx)).toBe(0);
		expect(plain.sources[0]).not.toContain('"delivery":"none"');
		expect(workUsage()).toContain("--no-deliver");
	});

	test("exposes every first-class operator domain without legacy board verbs", () => {
		const verbs = workVerbNames();
		for (const verb of [
			"epic-create",
			"epic-stage",
			"epic-close",
			"dispatcher-health-record",
			"approval-decide",
			"approval-audit-list",
			"interaction-respond",
			"interaction-audit-list",
			"interaction-outbox-list",
			"admission-replace",
			"resource-put",
			"budget-put",
			"fleet",
			"clusters",
			"scheduler",
		])
			expect(verbs).toContain(verb);
		for (const retired of ["claim", "release", "done", "next", "checkout"])
			expect(verbs).not.toContain(retired);
	});

	test("documents every registered verb", () => {
		const usage = workUsage();
		expect(usage).toStartWith(
			"tedix work — create, start and finish Work Items",
		);
		for (const verb of workVerbNames()) expect(usage).toContain(verb);
	});

	test("explains the scheduler truncation receipt", () => {
		expect(workUsage()).toContain("factsTruncated + truncatedFacts");
		expect(workUsage()).toContain("evaluation_required");
		expect(workUsage()).toContain("graphTruncated (ranking only)");
	});

	test("requests bounded advisory execution clusters", async () => {
		const bounded = makeContext();
		expect(await runWork("clusters", bounded.ctx)).toBe(0);
		expect(bounded.sources[0]).toContain("work.plan_work_execution_clusters");
		expect(bounded.sources[0]).toContain('"maxParallelism":8');
		expect(bounded.sources[0]).toContain('"candidateLimit":10');
		expect(workUsage()).toContain("resource-compatible waves");
	});

	test("requires and forwards an explicit tedi executor for operator clusters", async () => {
		const missing = makeContext({}, undefined, undefined, {
			authSource: "stored-login:user",
		});
		await expect(runWork("clusters", missing.ctx)).rejects.toThrow(
			"requires --executor-tedi",
		);
		const selected = makeContext(
			{ executorTedi: "55555555-5555-4555-8555-555555555555" },
			undefined,
			undefined,
			{ authSource: "stored-login:user" },
		);
		expect(await runWork("clusters", selected.ctx)).toBe(0);
		expect(selected.sources[0]).toContain(
			'"executor":{"type":"tedi","id":"55555555-5555-4555-8555-555555555555"}',
		);
	});

	test("routes interaction inbox, outbox, and audit reads to separate tools", async () => {
		const inbox = makeContext();
		expect(await runWork("interaction-list", inbox.ctx)).toBe(0);
		expect(inbox.sources[0]).toContain("work.list_work_interaction_cli_rows");

		const audit = makeContext();
		expect(await runWork("interaction-audit-list", audit.ctx)).toBe(0);
		expect(audit.sources[0]).toContain("work.list_work_interaction_audit");

		const outbox = makeContext();
		expect(await runWork("interaction-outbox-list", outbox.ctx)).toBe(0);
		expect(outbox.sources[0]).toContain("work.list_work_interaction_outbox");
	});

	test.each(["proposed", "accepted", "completed", "cancelled", undefined])(
		"interaction-list JSON preserves Work disposition %s",
		async (disposition) => {
			const workItem = {
				id: ITEM,
				title: "Check compatibility",
				projectId: null,
				...(disposition === undefined ? {} : { disposition }),
			};
			const { ctx } = makeContext({}, undefined, () => ({
				data: [
					{
						request: { id: ATTEMPT, orgId: TEST_ORG, workItemId: ITEM },
						effectiveState: "open",
						canRespond: true,
						workItem,
					},
				],
				nextCursor: null,
				hasMore: false,
				observedAt: "2026-10-07T12:00:00Z",
			}));
			const result = await capture("interaction-list", ctx);
			expect(result.code).toBe(0);
			expect(result.err).toEqual([]);
			expect(JSON.parse(result.out[0]!).data[0].workItem).toEqual(workItem);
		},
	);

	test("loads structured input from inline JSON and calls the exact verb-first tool", async () => {
		const { ctx, sources } = makeContext({
			input: JSON.stringify({
				requestId: ITEM,
				expectedRequestVersion: 2,
			}),
		});
		expect(await runWork("interaction-cancel", ctx)).toBe(0);
		expect(sources[0]).toContain("work.cancel_work_interaction");
		expect(sources[0]).toContain('"expectedRequestVersion":2');
	});

	test.each([undefined, "Remove the scratch handoff"])(
		"confirms interaction cancellation and prints its result (reason: %s)",
		async (reason) => {
			const cancelled = { id: ITEM, state: "cancelled", version: 3 };
			const { ctx, sources } = makeContext(
				{ input: JSON.stringify({ expectedRequestVersion: 2 }), reason },
				undefined,
				(source) => {
					const input = JSON.parse(source.slice(source.indexOf("(") + 1, -1));
					if (input.confirmDestructive !== true)
						throw new Error("Output schema requires structured content");
					expect(input).toEqual({
						requestId: ITEM,
						expectedRequestVersion: 2,
						confirmDestructive: true,
						reason: reason ?? "User requested work interaction-cancel",
					});
					return cancelled;
				},
			);
			const result = await capture(`interaction-cancel ${ITEM}`, ctx);
			expect(result.code).toBe(0);
			expect(result.out.map((line) => JSON.parse(line))).toEqual([cancelled]);
			expect(sources).toHaveLength(1);
		},
	);

	test("lets the positional route id override an id embedded in JSON input", async () => {
		const routeId = "55555555-5555-4555-8555-555555555555";
		const { ctx, sources } = makeContext({
			input: JSON.stringify({
				requestId: ITEM,
				expectedRequestVersion: 2,
			}),
		});
		expect(await runWork(`interaction-cancel ${routeId}`, ctx)).toBe(0);
		expect(sources[0]).toContain(`"requestId":"${routeId}"`);
		expect(sources[0]).not.toContain(`"requestId":"${ITEM}"`);
	});

	test("loads structured input from an @path file", async () => {
		const directory = mkdtempSync(join(tmpdir(), "tedix-work-input-"));
		try {
			const path = join(directory, "case.json");
			writeFileSync(path, JSON.stringify({ caseId: ITEM }));
			const { ctx, sources } = makeContext({ input: `@${path}` });
			expect(await runWork("epic-get", ctx)).toBe(0);
			expect(sources[0]).toContain("work.get_work_case");
			expect(sources[0]).toContain(`"caseId":"${ITEM}"`);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("defaults bounded reads and rejects --as for every structured write", async () => {
		const bounded = makeContext({ limit: 17 });
		expect(await runWork("scheduler", bounded.ctx)).toBe(0);
		expect(bounded.sources[0]).toContain('"limit":17');
		expect(bounded.sources[0]).toContain('"candidateLimit":200');

		const mutation = makeContext({
			as: "cto",
			input: JSON.stringify({ caseId: ITEM, expectedVersion: 1 }),
		});
		await expect(runWork("epic-close", mutation.ctx)).rejects.toThrow(
			"--as selects a read-only tedi namespace",
		);
		expect(mutation.sources).toHaveLength(0);
	});

	test("rejects --as for structured reads instead of silently ignoring it", async () => {
		const { ctx, sources } = makeContext({ as: "cto", limit: 10 });
		await expect(runWork("scheduler", ctx)).rejects.toThrow(
			"does not expose a tedi-scoped callable",
		);
		expect(sources).toHaveLength(0);
	});
});

describe("canonical board errors and credentials", () => {
	test("recognizes contract and gateway error envelopes without hiding them as empty data", () => {
		expect(
			boardErrorFromValue({
				defined: true,
				code: "CONFLICT",
				status: 409,
				message: "attempt already active",
			}),
		).toMatchObject({ code: "CONFLICT", status: 409 });
		expect(
			boardErrorFromValue({ ok: false, error: "invalid limit" }),
		).toMatchObject({ code: "GATEWAY_REJECTED", message: "invalid limit" });
		expect(boardErrorFromValue({ data: [], pagination: {} })).toBeUndefined();
	});

	test("surfaces a gateway rejection in machine-readable list output", async () => {
		const { ctx } = makeContext({}, undefined, () => ({
			ok: false,
			error: "BAD_REQUEST: invalid disposition",
		}));
		const result = await capture("list", ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			error: { code: "GATEWAY_REJECTED" },
		});
	});

	test("refuses owner OAuth attribution from a detected coding harness", async () => {
		const session = "codex:33333333-3333-4333-8333-333333333333";
		const { ctx, sources } = makeContext({ session }, undefined, undefined, {
			authSource: "stored-login:tedix",
		});
		const result = await capture(`trailers ${ITEM}`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			error: { code: "EXTERNAL_AGENT_IDENTITY_REQUIRED" },
		});
		expect(sources).toHaveLength(0);
	});

	test("preserves an opaque external session key in immutable trailers", async () => {
		const { ctx } = makeContext({
			session: "codex:oss-license-20260810-01",
		});
		const result = await capture(`trailers ${ITEM}`, ctx);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			workItemId: ITEM,
			agentSession: "codex:oss-license-20260810-01",
			trailers: [
				`Work-Item: ${ITEM}`,
				"Agent-Session: codex:oss-license-20260810-01",
			],
		});
	});
});

describe("canonical list pagination and output", () => {
	const row = (index: number) => ({
		id: `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`,
		workKind: "coding",
		disposition: "accepted",
		riskLevel: "medium",
		priority: "normal",
		title: `Item ${index}`,
	});

	test("pages and stitches a requested window while preserving the server total", async () => {
		const all = Array.from({ length: 75 }, (_, index) => row(index));
		const { ctx, sources } = makeContext({ limit: 75 }, undefined, (source) => {
			const args = JSON.parse(
				source.match(/list_work_item_cli_rows\((\{[^)]*\})\)/)?.[1] ?? "{}",
			) as { limit: number; offset?: number };
			const offset = args.offset ?? 0;
			return {
				data: all.slice(offset, offset + args.limit),
				pagination: {
					limit: args.limit,
					offset,
					total: all.length,
					hasMore: offset + args.limit < all.length,
				},
			};
		});
		const result = await capture("list", ctx);
		const output = JSON.parse(result.out[0]!);
		expect(result.code).toBe(0);
		expect(sources).toHaveLength(2);
		expect(sources[0]).toContain('"limit":50');
		expect(sources[1]).toContain('"offset":50');
		expect(output.data).toHaveLength(75);
		expect(output.pagination).toMatchObject({
			limit: 75,
			offset: 0,
			total: 75,
			hasMore: false,
		});
	});

	test("sends canonical disposition, project UUID, and namespaced mine filters", async () => {
		const project = "70000000-0000-4000-8000-000000000001";
		const filtered = makeContext({
			disposition: "accepted",
			project,
		});
		expect((await capture("list", filtered.ctx)).code).toBe(0);
		expect(filtered.sources[0]).toContain('"disposition":"accepted"');
		expect(filtered.sources[0]).toContain(`"projectId":"${project}"`);
		expect(filtered.sources[0]).not.toContain("projectKey");
		expect(workUsage()).toMatch(/Discovery: list [^\n]*\n[^\n]*--project <id>/);

		const mine = makeContext({ as: "research-lead", mine: true });
		expect((await capture("list", mine.ctx)).code).toBe(WORK_EXIT_FAIL);
		expect(mine.nativeCalls).toEqual([]);
		await expect(
			runWork("list", makeContext({ mine: true }).ctx),
		).rejects.toThrow("needs --as <tediSlug>");
	});

	test("forwards kind, class, objective, executor and offset filters", async () => {
		const objective = "70000000-0000-4000-8000-0000000000ff";
		const { ctx, sources } = makeContext({
			kind: "research",
			workClass: "maintenance",
			objective,
			executor: "codex",
			offset: "40",
		});
		expect((await capture("list", ctx)).code).toBe(0);
		expect(sources[0]).toContain('"workKind":"research"');
		expect(sources[0]).toContain('"workClass":"maintenance"');
		expect(sources[0]).toContain(`"objectiveId":"${objective}"`);
		expect(sources[0]).toContain('"executor":"codex"');
		expect(sources[0]).toContain('"offset":40');
	});

	test("retains non-negative safe integer offsets", async () => {
		for (const offset of ["0", "1", "40", "9007199254740991"]) {
			const { ctx, sources } = makeContext({ offset });
			expect((await capture("list", ctx)).code).toBe(0);
			expect(sources).toHaveLength(1);
			expect(sources[0]).toContain(`"offset":${offset}`);
		}
	});

	test("rejects unsafe offsets before any gateway call", async () => {
		for (const offset of [
			"9007199254740992",
			"9007199254740993",
			"1e20",
			"Infinity",
			"1.5",
			"-9007199254740992",
		]) {
			const { ctx, sources, nativeCalls } = makeContext({ offset });
			await expect(runWork("list", ctx)).rejects.toThrow(
				"work list --offset requires a non-negative safe integer",
			);
			expect(sources).toEqual([]);
			expect(nativeCalls).toEqual([]);
		}
	});

	test("rejects unknown filter values before the gateway call", async () => {
		for (const [work, message] of [
			[{ kind: "bogus" }, "work list --kind must be one of"],
			[{ kind: "epic" }, "Epics are listed with: tedix work epics"],
			[{ kind: "case" }, "Epics are listed with: tedix work epics"],
			[{ workClass: "bogus" }, "work list --class must be one of"],
			[{ executor: "bogus" }, "work list --executor must be one of"],
			[{ objective: "not-a-uuid" }, "work list --objective requires"],
			[{ offset: "-1" }, "work list --offset requires"],
			[{ offset: "abc" }, "work list --offset requires"],
		] as const) {
			const { ctx, sources } = makeContext(work);
			await expect(runWork("list", ctx)).rejects.toThrow(message);
			expect(sources).toEqual([]);
		}
	});

	test("prints the next-page offset in table mode only while rows remain", async () => {
		const page = {
			data: [row(1)],
			pagination: { limit: 50, offset: 0, total: 75, hasMore: true },
		};
		const partial = makeContext({}, undefined, () => page, { json: false });
		const result = await capture("list", partial.ctx);
		expect(result.code).toBe(0);
		expect(result.out.join("\n")).toContain(
			"Showing 1 of 75 (use --offset 1 for the next page)",
		);

		const json = makeContext({}, undefined, () => page);
		const jsonResult = await capture("list", json.ctx);
		expect(jsonResult.out).toHaveLength(1);
		expect(JSON.parse(jsonResult.out[0]!)).toMatchObject({
			pagination: { total: 75, hasMore: true },
		});
	});

	test("omits the footer on a complete page", async () => {
		const { ctx } = makeContext(
			{},
			undefined,
			() => ({
				data: [row(1)],
				pagination: { limit: 50, offset: 0, total: 1, hasMore: false },
			}),
			{ json: false },
		);
		const result = await capture("list", ctx);
		expect(result.code).toBe(0);
		expect(result.out.join("\n")).not.toContain("Showing");
	});

	test("fails loudly on a truncated page in JSON mode", async () => {
		const { ctx } = makeContext({}, undefined, () => ({
			__tedix_truncated: true,
			marker: "--- TRUNCATED ---",
			originalType: "object",
			approxTokens: 9_999,
			maxTokens: 6_000,
			guidance: "narrow or paginate",
			preview: "x".repeat(18_000),
		}));
		const result = await capture("list", ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			error: { code: "RESULT_TRUNCATED" },
		});
	});

	test("renders canonical fields for humans and an honest empty state", () => {
		const table = renderWorkItemsTable([row(7)], { enabled: false });
		expect(table).toContain("KIND");
		expect(table).toContain("DISPOSITION");
		expect(table).toContain("RISK");
		expect(table).toContain("coding");
		expect(table).toContain("accepted");
		expect(table).toContain("Item 7");
		expect(renderWorkItemsTable([], { enabled: false })).toContain(
			"No work items.",
		);
	});
});

describe("canonical ID and title resolution", () => {
	const FULL_A = "aaaaaa11-2222-4333-8444-555555555555";
	const FULL_B = "aaaaaa22-2222-4333-8444-555555555555";

	test("a full UUID reads context, readiness and the latest Attempt without a prefix lookup", async () => {
		const { ctx, sources } = makeContext({}, undefined, (source) =>
			source.includes("list_work_attempt_cli_rows")
				? {
						data: [
							{
								id: ATTEMPT,
								attemptNumber: 1,
								runtimeState: "failed",
								outcome: "failed",
								executorType: "external_agent",
								executorId: "codex-7f3a9b12",
								startedAt: "2026-08-28T18:00:00.000Z",
								heartbeatAt: "2026-08-28T18:40:00.000Z",
								summary: "Failed: no commit",
							},
						],
					}
				: {
						workItem: { id: FULL_A, title: "Alpha" },
						comments: [],
						projections: [],
					},
		);
		const result = await capture(`context ${FULL_A}`, ctx);
		expect(result.code).toBe(0);
		expect(sources).toHaveLength(3);
		expect(sources[0]).toContain("get_work_items_by_id");
		expect(sources[0]).toContain(`"id":"${FULL_A}"`);
		expect(sources[1]).toContain("list_work_attempt_cli_rows");
		expect(sources[1]).toContain(`"id":"${FULL_A}"`);
		expect(sources[1]).toContain('"limit":1');
		expect(sources[2]).toContain("get_work_item_readiness");
		expect(sources[2]).toContain(`"id":"${FULL_A}"`);
		expect(sources.join("\n")).not.toContain("list_work_item_cli_rows");
		expect(JSON.parse(result.out[0]!).lastAttempt).toEqual({
			outcome: "failed",
			summary: "Failed: no commit",
		});
	});

	test("a unique mixed-case prefix resolves server-side before context", async () => {
		const { ctx, sources } = makeContext({}, undefined, (source) =>
			source.includes("list_work_item_cli_rows")
				? { data: [{ id: FULL_A, title: "Alpha" }] }
				: {
						workItem: { id: FULL_A, title: "Alpha" },
						comments: [],
						projections: [],
					},
		);
		expect((await capture("context AAAAAA11", ctx)).code).toBe(0);
		expect(sources[0]).toContain('"idPrefix":"aaaaaa11"');
		expect(sources[0]).toContain('"limit":2');
		expect(sources[1]).toContain(`"id":"${FULL_A}"`);
	});

	test("ambiguous and unknown prefixes fail with actionable identity details", async () => {
		const ambiguous = makeContext({}, undefined, () => ({
			data: [
				{ id: FULL_A, title: "Alpha" },
				{ id: FULL_B, title: "Beta" },
			],
		}));
		await expect(runWork("context aaaaaa", ambiguous.ctx)).rejects.toThrow(
			new RegExp(`ambiguous prefix aaaaaa.*${FULL_A}.*${FULL_B}`),
		);
		const missing = makeContext({}, undefined, () => ({ data: [] }));
		await expect(runWork("context ffffff", missing.ctx)).rejects.toThrow(
			"no work item matches prefix ffffff",
		);
	});

	test("find uses server-side title filtering and human output keeps the full id", async () => {
		const { ctx, sources } = makeContext(
			{},
			undefined,
			() => ({
				data: [
					{
						id: FULL_B,
						title: "Ship CLI factory views",
						disposition: "accepted",
					},
				],
			}),
			{ json: false },
		);
		const result = await capture("find CLI factory", ctx);
		expect(result.code).toBe(0);
		expect(sources[0]).toContain('"titleContains":"CLI factory"');
		expect(result.out.join("\n")).toContain(FULL_B);
	});

	test("returns current priority levels when searching older Work boards", async () => {
		const priorities = [
			"critical",
			"medium",
			undefined,
			"high",
			"low",
			"urgent",
			"normal",
		];
		const { ctx } = makeContext({}, undefined, () => ({
			data: priorities.map((priority) => ({
				id: FULL_B,
				title: "Priority",
				priority,
			})),
		}));
		const result = await capture("find Priority", ctx);
		expect(result.code).toBe(0);
		expect(
			JSON.parse(result.out[0]!).data.map(
				(row: { priority: string }) => row.priority,
			),
		).toEqual([
			"urgent",
			"normal",
			"normal",
			"high",
			"low",
			"urgent",
			"normal",
		]);
	});

	test("find keeps project, disposition and limit on prefix fallback", async () => {
		const project = "70000000-0000-4000-8000-000000000001";
		const { ctx, sources } = makeContext(
			{ project, disposition: "accepted", limit: 3 },
			undefined,
			(source) =>
				source.includes("idPrefix")
					? { data: [] }
					: { data: [{ id: FULL_A, title: "Commit deadbe11" }] },
		);
		await capture("find deadbe11", ctx);
		expect(sources).toHaveLength(2);
		for (const source of sources) {
			expect(source).toContain(`"projectId":"${project}"`);
			expect(source).toContain('"limit":3');
			expect(source).toContain('"disposition":"accepted"');
		}
	});

	test("find rejects invalid filters before reading the gateway", async () => {
		for (const filter of [
			{ project: "wrong-project" },
			{ limit: 101 },
			{ limit: 0 },
			{ limit: 2.5 },
			{ disposition: "running" },
		]) {
			const { ctx, sources } = makeContext(filter);
			await expect(runWork("find plugin", ctx)).rejects.toThrow();
			expect(sources).toHaveLength(0);
		}
	});

	test("find falls back from a hex id prefix to a title search", async () => {
		const { ctx, sources } = makeContext({}, undefined, (source) =>
			source.includes("idPrefix")
				? { data: [] }
				: { data: [{ id: FULL_A, title: "Commit deadbe11" }] },
		);
		const result = await capture("find deadbe11", ctx);
		expect(result.code).toBe(0);
		expect(sources).toHaveLength(2);
		expect(sources[0]).toContain('"idPrefix":"deadbe11"');
		expect(sources[1]).toContain('"titleContains":"deadbe11"');
	});
});

describe("Work executor assignment", () => {
	test("assigns an accountable owner to the same item before acceptance", async () => {
		const fixture = makeContext({ owner: "user:person", doneWhen: "Done" });
		expect((await capture(`accept ${ITEM}`, fixture.ctx)).code).toBe(0);
		expect(fixture.sources).toEqual([
			`work.update_work_item_specification(${JSON.stringify({ id: ITEM, accountableOwnerType: "user", accountableOwnerId: "person" })})`,
			`work.accept_work_item(${JSON.stringify({ id: ITEM, acceptanceContract: { version: 1, doneLooksLike: "Done" } })})`,
		]);
	});

	test("rejects an invalid owner before mutation", async () => {
		const fixture = makeContext({ owner: "person", doneWhen: "Done" });
		await expect(runWork(`accept ${ITEM}`, fixture.ctx)).rejects.toThrow(
			"--owner must be",
		);
		expect(fixture.sources).toHaveLength(0);
	});

	test("owner assignment refusal prevents acceptance", async () => {
		const fixture = makeContext(
			{ owner: "user:person", doneWhen: "Done" },
			undefined,
			() => ({
				defined: true,
				code: "FORBIDDEN",
				status: 403,
				message: "Owner assignment denied",
			}),
		);
		expect((await capture(`accept ${ITEM}`, fixture.ctx)).code).toBe(
			WORK_EXIT_FAIL,
		);
		expect(fixture.sources).toHaveLength(1);
		expect(fixture.sources[0]).toStartWith(
			"work.update_work_item_specification(",
		);
	});

	test.each([
		"codex",
		"claude-code",
		"opencode",
		"devin",
		"any-local",
		"human",
		"tedi",
	])("forwards %s on create and assigns it before accept", async (executor) => {
		const created = makeContext({ project: ITEM, executor: ` ${executor} ` });
		expect((await capture("create Executor smoke", created.ctx)).code).toBe(0);
		expect(created.sources).toHaveLength(1);
		expect(created.sources[0]).toContain(
			`"executorReference":${JSON.stringify({ type: executor === "human" ? "human" : executor === "tedi" ? "tedi" : "external_agent", id: executor })}`,
		);
		expect(created.sources[0]).not.toContain('"executor":');
		const accepted = makeContext({ executor, doneWhen: "Assignment persists" });
		expect((await capture(`accept ${ITEM}`, accepted.ctx)).code).toBe(0);
		expect(accepted.sources).toEqual([
			`work.update_work_item_specification(${JSON.stringify({ id: ITEM, executorReference: { type: executor === "human" ? "human" : executor === "tedi" ? "tedi" : "external_agent", id: executor } })})`,
			`work.accept_work_item(${JSON.stringify({ id: ITEM, acceptanceContract: { version: 1, doneLooksLike: "Assignment persists" } })})`,
		]);
	});

	test("local:tedi assigns the Mac tedi lane as an external agent, not the cloud tedi", async () => {
		const created = makeContext({ project: ITEM, executor: "local:tedi" });
		expect((await capture("create Local tedi", created.ctx)).code).toBe(0);
		expect(created.sources[0]).toContain(
			'"executorReference":{"type":"external_agent","id":"tedi"}',
		);
	});

	test("edits an accepted Work executor without resubmitting acceptance", async () => {
		const fixture = makeContext({ executor: "thread-host" }, undefined, () => ({
			id: ITEM,
			disposition: "accepted",
		}));
		expect((await capture(`edit ${ITEM}`, fixture.ctx)).code).toBe(0);
		expect(fixture.sources).toEqual([
			`work.update_work_item_specification(${JSON.stringify({ id: ITEM, executorReference: { type: "external_agent", id: "thread-host" } })})`,
		]);
	});

	test.each(["bogus", "", "   "])(
		"rejects executor %j before requests",
		async (executor) => {
			for (const command of ["create Invalid executor", `accept ${ITEM}`]) {
				const fixture = makeContext({
					project: ITEM,
					executor,
					doneWhen: "Done",
				});
				await expect(runWork(command, fixture.ctx)).rejects.toThrow(
					"--executor must be one of",
				);
				expect(fixture.sources).toHaveLength(0);
			}
		},
	);

	test("omitting executor sends no assignment", async () => {
		const created = makeContext({ project: ITEM });
		expect((await capture("create Unassigned", created.ctx)).code).toBe(0);
		expect(created.sources[0]).not.toContain('"executor"');
		expect(created.sources[0]).not.toContain('"executorReference"');
		const accepted = makeContext({ doneWhen: "Done" });
		expect((await capture(`accept ${ITEM}`, accepted.ctx)).code).toBe(0);
		expect(accepted.sources).toHaveLength(1);
		expect(accepted.sources[0]).toStartWith("work.accept_work_item(");
	});

	test("missing acceptance outcome does not assign an executor", async () => {
		const fixture = makeContext({ executor: "codex" });
		await expect(runWork(`accept ${ITEM}`, fixture.ctx)).rejects.toThrow(
			"--done-when",
		);
		expect(fixture.sources).toHaveLength(0);
	});

	test("assignment refusal prevents acceptance", async () => {
		const fixture = makeContext(
			{ executor: "codex", doneWhen: "Done" },
			undefined,
			() => ({
				defined: true,
				code: "FORBIDDEN",
				status: 403,
				message: "Assignment denied",
			}),
		);
		const result = await capture(`accept ${ITEM}`, fixture.ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(fixture.sources).toHaveLength(1);
		expect(fixture.sources[0]).toStartWith(
			"work.update_work_item_specification(",
		);
	});

	test("acceptance refusal reports retained assignment", async () => {
		const fixture = makeContext(
			{ executor: "codex", doneWhen: "Done" },
			undefined,
			(source) =>
				source.includes("accept_work_item")
					? {
							defined: true,
							code: "CONFLICT",
							status: 409,
							message: "Already accepted",
						}
					: { id: ITEM },
			{ json: false },
		);
		const result = await capture(`accept ${ITEM}`, fixture.ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(fixture.sources).toHaveLength(2);
		expect(result.err.join("\n")).toContain("executor is assigned to codex");
	});
});

describe("canonical create validation", () => {
	const OBJECTIVE = "12345678-1234-4234-8234-123456789012";
	const PROJECT = "87654321-4321-4321-8321-210987654321";

	test("rejects purposeless and unbounded exception work before the network", async () => {
		const purposeless = makeContext();
		await expect(
			runWork("create Fix production", purposeless.ctx),
		).rejects.toThrow("requires a purpose");
		expect(purposeless.sources).toHaveLength(0);
		const unbounded = makeContext({ workClass: "hygiene" });
		await expect(runWork("create Sweep debt", unbounded.ctx)).rejects.toThrow(
			"requires --expires",
		);
		expect(unbounded.sources).toHaveLength(0);
	});

	test("rejects invalid objective, project, kind, priority, and class locally", async () => {
		for (const work of [
			{ objective: "not-a-uuid" },
			{ objective: OBJECTIVE, project: "legacy-project-key" },
			{ objective: OBJECTIVE, kind: "epic" },
			{ objective: OBJECTIVE, priority: "invalid" },
			{ workClass: "objective", expires: "72h" },
		]) {
			const fixture = makeContext(work);
			await expect(runWork("create Invalid", fixture.ctx)).rejects.toThrow();
			expect(fixture.sources).toHaveLength(0);
		}
	});

	test("emits adapter-neutral kind and canonical project UUID", async () => {
		const { ctx, sources } = makeContext({
			objective: OBJECTIVE,
			project: PROJECT,
			kind: "research",
			priority: "high",
		});
		expect((await capture("create Research scheduling", ctx)).code).toBe(0);
		expect(sources[0]).toContain("work.create_work_items");
		expect(sources[0]).toContain('"workKind":"research"');
		expect(sources[0]).toContain(`"projectId":"${PROJECT}"`);
		expect(sources[0]).not.toContain("projectKey");
		expect(sources[0]).not.toContain("itemType");
	});

	test("creates with inherited project purpose and reports overridden defaults", async () => {
		for (const defaults of [{}, { workClass: "maintenance", expires: "24h" }]) {
			const { ctx, sources } = makeContext(
				{ project: PROJECT, kind: "coding", ...defaults },
				undefined,
				() => ({ id: ITEM, objectiveId: OBJECTIVE, workClass: "objective" }),
				{ json: false },
			);
			const result = await capture("create Maintain example", ctx);
			expect(result.code).toBe(0);
			expect(sources[0]).toContain(`"projectId":"${PROJECT}"`);
			if (defaults.workClass)
				expect(result.out.join("\n")).toContain(
					`Inherited objective ${OBJECTIVE}`,
				);
		}
	});

	test("normalizes duration and ISO exception expiries", () => {
		const now = Date.parse("2026-08-20T00:00:00.000Z");
		expect(expiresToIso("72h", now)).toBe("2026-08-23T00:00:00.000Z");
		expect(expiresToIso("7d", now)).toBe("2026-08-27T00:00:00.000Z");
		expect(expiresToIso("2026-09-01T00:00:00Z")).toBe(
			"2026-09-01T00:00:00.000Z",
		);
		expect(() => expiresToIso("eventually")).toThrow("--expires");
	});
});

describe("canonical context JSON and human rendering", () => {
	const payload = {
		workItem: {
			id: ITEM,
			workKind: "research",
			disposition: "accepted",
			riskLevel: "medium",
			priority: "high",
			title: "Research agent scheduling",
			description: "  Evidence-backed scheduling context.  ",
			metadata: { huge: "not projected" },
			acceptanceContract: { claims: [] },
		},
		comments: Array.from({ length: 7 }, (_, index) => ({
			eventType: "comment",
			body: `Comment ${index}`,
			createdAt: `2026-08-20T00:0${index}:00.000Z`,
		})),
		projections: [
			{ provider: "linear", externalUrl: "https://linear.example/item" },
		],
	};

	test("JSON emits the compact context brief with bounded recent comments", async () => {
		const { ctx } = makeContext({}, undefined, () => payload);
		const result = await capture(`context ${ITEM}`, ctx);
		const output = JSON.parse(result.out[0]!);
		expect(result.code).toBe(0);
		expect(output).toMatchObject({
			id: ITEM,
			workKind: "research",
			disposition: "accepted",
			description: "Evidence-backed scheduling context.",
			commentCount: 7,
		});
		expect(output.recentComments).toHaveLength(5);
		expect(output.links).toEqual([
			{ provider: "linear", ref: "https://linear.example/item" },
		]);
		expect(output.metadata).toBeUndefined();
	});

	test("human context renders title, disposition, description, links, and recent comments", async () => {
		const { ctx } = makeContext({}, undefined, () => payload, { json: false });
		const result = await capture(`context ${ITEM}`, ctx);
		const text = result.out.join("\n");
		expect(result.code).toBe(0);
		expect(text).toContain("Research agent scheduling");
		expect(text).toContain("accepted");
		expect(text).toContain("Evidence-backed scheduling context.");
		expect(text).toContain("https://linear.example/item");
		expect(text).toContain("Recent comments (5 of 7)");
	});

	test("context surfaces gateway truncation instead of rendering a partial brief", async () => {
		const { ctx } = makeContext({}, undefined, () => ({
			__tedix_truncated: true,
			marker: "--- TRUNCATED ---",
			originalType: "object",
			approxTokens: 8_000,
			maxTokens: 6_000,
			guidance: "narrow the context projection",
			preview: "partial",
		}));
		const result = await capture(`context ${ITEM}`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			error: { code: "RESULT_TRUNCATED" },
		});
	});
});

describe("work item ledger reads", () => {
	const EVIDENCE_A = "55555555-5555-4555-8555-555555555555";
	const EVIDENCE_B = "66666666-6666-4666-8666-666666666666";

	function evidenceRow(
		id: string,
		claimKey: string,
		disposition: string,
	): Record<string, unknown> {
		return {
			id,
			claimKey,
			kind: "test_report",
			disposition,
			uri: `artifact://${claimKey}`,
			attemptId: ATTEMPT,
			submittedByType: "external_agent",
			submittedById: "codex-7f3a9b12",
			submittedAt: "2026-08-28T18:00:00.000Z",
			reviewedByType: disposition === "pending" ? null : "tedi",
			reviewedById: disposition === "pending" ? null : "cto-9911aabb",
			reviewedAt: disposition === "pending" ? null : "2026-08-28T19:30:00.000Z",
		};
	}

	test("evidence reads the ledger and returns discoverable evidence ids", async () => {
		const { ctx, sources } = makeContext({}, undefined, () => ({
			data: [
				evidenceRow(EVIDENCE_A, "tests", "accepted"),
				evidenceRow(EVIDENCE_B, "deploy", "pending"),
			],
			nextCursor: null,
		}));
		const result = await capture(`evidence ${ITEM}`, ctx);
		expect(result.code).toBe(0);
		expect(sources[0]).toContain("work.list_work_evidence_cli_rows");
		expect(sources[0]).toContain(`"id":"${ITEM}"`);
		expect(sources[0]).toContain('"limit":25');
		const payload = JSON.parse(result.out[0]!) as {
			data: { id: string }[];
			nextCursor: unknown;
		};
		expect(payload.data.map((e) => e.id)).toEqual([EVIDENCE_A, EVIDENCE_B]);
		expect(payload.nextCursor).toBeNull();
	});

	test("evidence filters client-side and never invents a server-side filter", async () => {
		const { ctx, sources } = makeContext(
			{ disposition: "accepted", claimKey: "tests" },
			undefined,
			() => ({
				data: [
					evidenceRow(EVIDENCE_A, "tests", "accepted"),
					evidenceRow(EVIDENCE_B, "tests", "pending"),
				],
				nextCursor: null,
			}),
		);
		const result = await capture(`evidence ${ITEM}`, ctx);
		expect(result.code).toBe(0);
		// The board takes only { id, limit }; the filters never reach the wire.
		expect(sources[0]).toContain(
			`work.list_work_evidence_cli_rows({"id":"${ITEM}","limit":25})`,
		);
		const payload = JSON.parse(result.out[0]!) as { data: { id: string }[] };
		expect(payload.data.map((e) => e.id)).toEqual([EVIDENCE_A]);
	});

	test("evidence rejects a disposition the evidence ledger cannot hold", async () => {
		const { ctx, sources } = makeContext({ disposition: "completed" });
		await expect(runWork(`evidence ${ITEM}`, ctx)).rejects.toThrow(
			"pending|accepted|rejected|superseded",
		);
		expect(sources).toHaveLength(0);
	});

	test("evidence requires a work item id", async () => {
		const { ctx } = makeContext();
		await expect(runWork("evidence", ctx)).rejects.toThrow(
			"work evidence requires a work item id",
		);
	});

	test("a board error exits non-zero instead of rendering an empty ledger", async () => {
		const { ctx } = makeContext({}, undefined, () => ({
			defined: true,
			code: "NOT_FOUND",
			status: 404,
			message: "Work Item not found",
		}));
		const result = await capture(`evidence ${ITEM}`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			error: { code: "NOT_FOUND" },
		});
	});

	test("attempts and events read their own ledger keys", async () => {
		const attemptCtx = makeContext({ limit: 3 }, undefined, () => ({
			data: [
				{
					id: ATTEMPT,
					attemptNumber: 1,
					runtimeState: "finished",
					outcome: "succeeded",
					executorType: "external_agent",
					executorId: "codex-7f3a9b12",
					startedAt: "2026-08-28T18:00:00.000Z",
					heartbeatAt: "2026-08-28T18:40:00.000Z",
				},
			],
			nextCursor: null,
		}));
		expect((await capture(`attempts ${ITEM}`, attemptCtx.ctx)).code).toBe(0);
		expect(attemptCtx.sources[0]).toContain("work.list_work_attempt_cli_rows");
		expect(attemptCtx.sources[0]).toContain('"limit":3');

		// runCode is faked, so the mock returns what the in-sandbox projection
		// would have produced; the `events` row key is asserted on the source.
		const eventCtx = makeContext({}, undefined, () => ({
			data: [
				{
					sequence: 4,
					id: EVIDENCE_A,
					eventType: "evidence_reviewed",
					actorType: "tedi",
					actorId: "cto-9911aabb",
					attemptId: ATTEMPT,
					occurredAt: "2026-08-28T19:30:00.000Z",
				},
			],
			next: null,
		}));
		const events = await capture(`events ${ITEM}`, eventCtx.ctx);
		expect(events.code).toBe(0);
		expect(eventCtx.sources[0]).toContain("work.list_work_event_cli_rows");
		expect(eventCtx.nativeCalls.at(-1)?.name).toContain(
			"list_work_event_cli_rows",
		);
		expect(eventCtx.nativeCalls.at(-1)?.options).toMatchObject({
			retryable: false,
		});
		const payload = JSON.parse(events.out[0]!) as { data: unknown[] };
		expect(payload.data).toHaveLength(1);
	});

	test("--limit is clamped to the board ledger ceiling", async () => {
		const { ctx, sources } = makeContext({ limit: 5_000 }, undefined, () => ({
			data: [],
			nextCursor: null,
		}));
		expect((await capture(`evidence ${ITEM}`, ctx)).code).toBe(0);
		expect(sources[0]).toContain('"limit":100');
	});

	test("filterEvidenceRows narrows on both axes and is a no-op when unset", () => {
		const rows = [
			evidenceRow(EVIDENCE_A, "tests", "accepted"),
			evidenceRow(EVIDENCE_B, "deploy", "pending"),
		];
		expect(filterEvidenceRows(rows, {})).toHaveLength(2);
		expect(filterEvidenceRows(rows, { claimKey: "deploy" })).toEqual([
			rows[1]!,
		]);
		expect(filterEvidenceRows(rows, { disposition: "accepted" })).toEqual([
			rows[0]!,
		]);
		expect(
			filterEvidenceRows(rows, { claimKey: "deploy", disposition: "accepted" }),
		).toEqual([]);
	});

	test("principalLabel abbreviates the principal without losing its type", () => {
		expect(principalLabel("external_agent", "codex-7f3a9b12")).toBe(
			"agent:codex-7f",
		);
		expect(principalLabel("tedi", "cto")).toBe("tedi:cto");
		expect(principalLabel("user", null)).toBe("—");
	});

	test("renders aligned ledger columns and honest empty states", () => {
		const table = renderWorkEvidenceTable(
			[evidenceRow(EVIDENCE_A, "tests", "accepted")],
			{ enabled: false },
		);
		const [header, row] = table.split("\n");
		expect(header).toContain("CLAIM");
		expect(header).toContain("DISPOSITION");
		expect(header).toContain("URI");
		expect(row).toContain(EVIDENCE_A.slice(0, 8));
		expect(row).toContain("artifact://tests");
		// Aligned columns: DISPOSITION starts at the same offset in both rows.
		expect(row!.indexOf("accepted")).toBe(header!.indexOf("DISPOSITION"));

		expect(renderWorkEvidenceTable([], { enabled: false })).toContain(
			"No evidence.",
		);
		expect(renderWorkAttemptsTable([], { enabled: false })).toContain(
			"No attempts.",
		);
		expect(renderWorkEventsTable([], { enabled: false })).toContain(
			"No events.",
		);
	});

	test("the ledger verbs are registered and documented", () => {
		const verbs = workVerbNames();
		for (const verb of ["evidence", "attempts", "events"])
			expect(verbs).toContain(verb);
		const usage = workUsage();
		expect(usage).toContain("evidence <id>");
		expect(usage).toContain("attempts <id>");
		expect(usage).toContain("events <id>");
		expect(usage).toContain("CLIENT-SIDE");
	});
});

describe("accept states the outcome in plain language", () => {
	test("--done-when IS the whole contract", () => {
		expect(
			buildAcceptanceContract("  The ship lane deploys apps/os  "),
		).toEqual({ version: 1, doneLooksLike: "The ship lane deploys apps/os" });
	});

	test("writes no claims, evidence kinds, or review requirement", () => {
		const contract = buildAcceptanceContract("Done");
		expect(contract).not.toHaveProperty("claims");
		expect(contract).not.toHaveProperty("requiresIndependentReview");
		expect(JSON.stringify(contract)).not.toContain("evidenceKinds");
	});

	test("refuses an accept that states no outcome at all", () => {
		expect(() => buildAcceptanceContract("   ")).toThrow(/--done-when/);
	});

	test("routes --done-when through the board accept call", async () => {
		const { ctx, sources } = makeContext({ doneWhen: "The gate is gone" });
		expect(await runWork(`accept ${ITEM}`, ctx)).toBe(0);
		expect(sources[0]).toContain("work.accept_work_item");
		expect(sources[0]).toContain('"doneLooksLike":"The gate is gone"');
	});
});

describe("settle carries verified commits", () => {
	let repo: string;
	let head: string;

	function git(args: string[], cwd: string): string {
		const result = Bun.spawnSync(["git", ...args], {
			cwd,
			env: detachedGitEnv(),
		});
		expect(result.exitCode).toBe(0);
		return new TextDecoder().decode(result.stdout).trim();
	}

	beforeAll(() => {
		repo = mkdtempSync(join(tmpdir(), "work-settle-commit-"));
		git(["init", "--quiet"], repo);
		git(["config", "user.email", "test@example.com"], repo);
		git(["config", "user.name", "Test"], repo);
		writeFileSync(join(repo, "file.txt"), "content\n");
		git(["add", "."], repo);
		git(["commit", "--quiet", "-m", "first"], repo);
		head = git(["rev-parse", "HEAD"], repo);
	});

	afterAll(() => rmSync(repo, { force: true, recursive: true }));

	test("omitting --commit sends no settlement metadata", () => {
		expect(resolveSettlementCommits(undefined, repo)).toBeUndefined();
		expect(resolveSettlementCommits([], repo)).toBeUndefined();
	});

	// The short sha `git push` prints is a legal input, which is exactly what
	// removes the motive to hand-extend one.
	test("expands abbreviated commits and removes duplicates", () => {
		expect(resolveSettlementCommits([head.slice(0, 8), head], repo)).toEqual([
			head,
		]);
	});

	test("preserves order across several distinct commits", () => {
		git(["commit", "--quiet", "--allow-empty", "-m", "second"], repo);
		const second = git(["rev-parse", "HEAD"], repo);
		expect(resolveSettlementCommits([second, head.slice(0, 9)], repo)).toEqual([
			second,
			head,
		]);
	});

	// The anti-fabrication property that replaces the digest ceremony: a made-up
	// sha fails at the terminal that typed it, not silently downstream.
	test("refuses a fabricated sha locally, before any board call", () => {
		expect(() =>
			resolveSettlementCommits([`${head.slice(0, 9)}${"0".repeat(31)}`], repo),
		).toThrow(/does not resolve to a commit/);
	});

	test("settle sends resolved commits through the typed field", async () => {
		const { ctx, sources } = makeContext(
			{ outcome: "succeeded", commit: [head.slice(0, 8)] },
			ATTEMPT,
		);
		const cwd = process.cwd();
		process.chdir(repo);
		try {
			expect(await runWork(`settle ${ITEM}`, ctx)).toBe(0);
		} finally {
			process.chdir(cwd);
		}
		expect(sources[0]).toContain("work.settle_work_item_attempt");
		expect(sources[0]).toContain(`"commitShas":["${head}"]`);
	});
});

describe("work context brief omits retired review leases", () => {
	test("human output retains the reviewer without a historical lease", () => {
		const lines: string[] = [];
		const prior = console.log;
		console.log = (...values: unknown[]) =>
			lines.push(values.map(String).join(" "));
		try {
			renderContextBrief(
				{
					workItem: {
						id: "work",
						title: "Current work",
						reviewerType: "tedi",
						reviewerId: "retired-reviewer",
						reviewerLeaseExpiresAt: "2026-09-05T02:48:05.717Z",
					},
				},
				{ enabled: false },
			);
		} finally {
			console.log = prior;
		}
		expect(lines.join("\n")).toContain("Current work");
		expect(lines.join("\n")).toContain("reviewer tedi:retired-");
		expect(lines.join("\n")).not.toMatch(/lease|2026-09-05/);
	});
	test.each([
		{ id: "work" },
		{
			id: "work",
			reviewerType: "tedi",
			reviewerId: "retired-reviewer",
			reviewerLeaseExpiresAt: "2026-09-05T02:48:05.717Z",
		},
	])("--json retains assignments without a retired lease for %j", (item) => {
		const brief = contextBriefJson({ workItem: item });
		expect(brief).toHaveProperty(
			"reviewerId",
			"reviewerId" in item ? item.reviewerId : null,
		);
		expect(brief).toHaveProperty(
			"reviewerType",
			"reviewerType" in item ? item.reviewerType : null,
		);
		expect(brief).not.toHaveProperty("reviewerLeaseExpiresAt");
	});

	test("carries the project brief so a fresh session need not search", () => {
		const brief = contextBriefJson({
			workItem: { id: "x", projectId: "p" },
			project: { id: "p", name: "GATEWAY", description: " Purpose. " },
		}) as Record<string, unknown>;
		expect(brief.projectName).toBe("GATEWAY");
		expect(brief.projectBrief).toBe("Purpose.");
		const bare = contextBriefJson({ workItem: { id: "x" } }) as Record<
			string,
			unknown
		>;
		expect(bare.projectBrief).toBeNull();
	});

	test("says how the last attempt ended and why", () => {
		const runnerMetrics = {
			tokensIn: null,
			tokensOut: null,
			wallTimeMs: 3660000,
			admissionCount: 2,
		};
		const brief = contextBriefJson({
			workItem: { id: "x" },
			lastAttempt: {
				outcome: "failed",
				summary: "Failed: no commit\n",
				runnerMetrics,
			},
		}) as Record<string, unknown>;
		expect(brief.lastAttempt).toEqual({
			outcome: "failed",
			summary: "Failed: no commit",
			runnerMetrics,
		});
	});
});

describe("work attempts distinguishes sessions sharing one principal", () => {
	test("prefers the human-meaningful external session key", () => {
		expect(
			attemptSessionLabel({
				externalSessionKey: "claude-code:b11270cc-4446-4cb2-888b-7fda6b2c360d",
				executorSessionId: "5eed0022-0000-4000-8000-000000000022",
			}),
		).toBe("claude-code:b11270cc-4446-4cb2-888b-7fda6b2c360d");
	});

	test("falls back to the session uuid when no key is present", () => {
		expect(
			attemptSessionLabel({
				executorSessionId: "5eed0022-0000-4000-8000-000000000022",
			}),
		).toBe("5eed0022");
	});

	test("says nothing rather than guessing when neither is present", () => {
		expect(attemptSessionLabel({})).toBe("—");
		expect(attemptSessionLabel({ externalSessionKey: "   " })).toBe("—");
	});

	test("the rendered table carries the session, not just the shared principal", () => {
		const table = renderWorkAttemptsTable(
			[
				{
					id: "5eed0003-0000-4000-8000-000000000003",
					attemptNumber: 1,
					runtimeState: "running",
					executorType: "external_agent",
					executorId: "5eed0013-0000-4000-8000-000000000013",
					externalSessionKey: "codex:codex-factory-eval-20260904",
				},
			],
			{ enabled: false },
		);
		expect(table).toContain("SESSION");
		// The whole point: two sessions share 5eed0013, so the principal alone
		// cannot answer "who ran this".
		expect(table).toContain("codex:codex-factory");
	});
});

describe("selected chat Work checkpoint", () => {
	const ORG = "44444444-4444-4444-8444-444444444444";
	const PROJECT = "55555555-5555-4555-8555-555555555555";
	const REQUEST = "66666666-6666-4666-8666-666666666666";
	const CHAT = "77777777-7777-4777-8777-777777777777";
	const gateway = "https://tedix.mcp.tedix.dev/mcp";
	const binding = {
		status: "bound" as const,
		workspace: "test",
		mcpUrl: gateway,
		org: "org_test",
		projectId: PROJECT,
		workItemId: ITEM,
		contextSessionId: CHAT,
		contextSource: "chat" as const,
	};
	function fixture(
		options: {
			item?: unknown;
			page?: unknown;
			binding?: typeof binding;
			gateway?: string;
			org?: string;
			runtime?: unknown;
		} = {},
	) {
		const page = options.page ?? {
			data: [
				{
					canRespond: true,
					effectiveState: "open",
					request: {
						id: REQUEST,
						workItemId: ITEM,
						orgId: ORG,
						version: 2,
						kind: "coordination",
						subject: "Guardian finding",
						prompt: "Check contract",
						promptComplete: true,
					},
				},
			],
			nextCursor: null,
			hasMore: false,
			observedAt: "2026-10-03T10:00:00Z",
		};
		const { ctx, sources } = makeContext({}, undefined, (source) =>
			source.includes("codemode.__runtime")
				? (options.runtime ?? {
						mode: "stateless",
						surface: "mcp-gateway",
						organizationId: ORG,
						actor: { authType: "user" },
					})
				: source.includes("list_work_interaction_cli_rows")
					? page
					: (options.item ?? {
							workItem: {
								id: ITEM,
								projectId: PROJECT,
								orgId: ORG,
								disposition: "accepted",
							},
						}),
		);
		ctx.resolveContext = () => options.binding ?? binding;
		ctx.mcpUrl = options.gateway ?? gateway;
		ctx.organizationId = options.org ?? ORG;
		const callTool = ctx.client.callTool.bind(ctx.client);
		ctx.client.callTool = (async (
			name: string,
			args: Record<string, unknown>,
			options: Parameters<TedixHomeClient["callTool"]>[2],
		) => {
			if (name === "get_info") {
				const bootstrap = nativeBootstrapFixture();
				const runtime = optionsRuntime;
				bootstrap.nativeContext.organizationId = ORG;
				if (runtime && typeof runtime === "object") {
					const { mode: _mode, ...nativeRuntime } = runtime as Record<
						string,
						unknown
					>;
					Object.assign(bootstrap.nativeContext, nativeRuntime);
				}
				return bootstrap;
			}
			return callTool(name, args, options);
		}) as TedixHomeClient["callTool"];
		const optionsRuntime = options.runtime;
		return { ctx, sources };
	}
	test("checkpoint accepts Work disposition in its directed inbox", async () => {
		const workItem = {
			id: ITEM,
			title: "Check contract",
			projectId: PROJECT,
			disposition: "accepted",
		};
		const { ctx } = fixture({
			page: {
				data: [
					{
						canRespond: true,
						effectiveState: "open",
						request: {
							id: REQUEST,
							orgId: ORG,
							workItemId: ITEM,
							kind: "coordination",
							prompt: "Check contract",
							promptComplete: true,
						},
						workItem,
					},
				],
				nextCursor: null,
				hasMore: false,
				observedAt: "2026-10-03T10:00:00Z",
			},
		});
		const result = await capture("checkpoint", ctx);
		expect(result.code).toBe(0);
		expect(result.err).toEqual([]);
		expect(JSON.parse(result.out[0]!).requests[0].id).toBe(REQUEST);
	});

	test("reads exact selected chat Work and directed inbox without writes", async () => {
		const { ctx, sources } = fixture();
		const result = await capture("checkpoint", ctx);
		expect(result.code).toBe(0);
		const data = JSON.parse(result.out[0]!);
		expect(data.chatId).toBe(CHAT);
		expect(data.receipt).toBe("retrieved");
		expect(data.requests[0].version).toBe(2);
		expect(data.guidance).toContain("not acknowledgment or action");
		expect(sources).toHaveLength(2);
		expect(sources.join("\n")).not.toMatch(
			/respond_work|add_comment|start_work|settle_work/,
		);
		expect(sources[1]).toContain(`"workItemId":"${ITEM}"`);
	});
	test("returns a bounded inbox page with its canonical continuation cursor", async () => {
		const cursor = {
			at: "2026-10-03 09:59:00",
			id: "66666666-6666-4666-8666-666666666664",
		};
		const { ctx, sources } = fixture({
			page: {
				data: Array.from({ length: 5 }, (_, index) => ({
					canRespond: true,
					effectiveState: "open",
					request: {
						id: `66666666-6666-4666-8666-66666666666${index}`,
						workItemId: ITEM,
						orgId: ORG,
						version: 1,
						subject: "Guardian finding",
						prompt: "Check contract",
						promptComplete: true,
					},
				})),
				nextCursor: cursor,
				hasMore: true,
				observedAt: "2026-10-03T10:00:00Z",
			},
		});
		const result = await capture("checkpoint", ctx);
		expect(result.code).toBe(0);
		const data = JSON.parse(result.out[0]!);
		expect(data.requests).toHaveLength(5);
		expect(data.nextCursor).toEqual(cursor);
		expect(data.hasMore).toBe(true);
		expect(sources).toHaveLength(2);
	});
	test("rejects malformed inbox continuation cursors", async () => {
		for (const nextCursor of ["opaque", { at: 123, id: REQUEST }]) {
			const { ctx } = fixture({
				page: {
					data: [],
					nextCursor,
					hasMore: true,
					observedAt: "2026-10-03T10:00:00Z",
					// An unknown field is ignored; the bad cursor beside it is not.
					addedByServer: true,
				},
			});
			const result = await capture("checkpoint", ctx);
			expect(result.code).toBe(WORK_EXIT_FAIL);
			expect([...result.out, ...result.err].join(" ")).toContain("nextCursor");
		}
	});
	test("verifies stored-login organization from authenticated bootstrap", async () => {
		const { ctx } = fixture();
		delete ctx.organizationId;
		ctx.authSource = "stored-login:test";
		expect((await capture("checkpoint", ctx)).code).toBe(0);
	});
	test("runtime failure or missing tenant fails closed before Work reads", async () => {
		for (const runtime of [
			{
				mode: "stateless",
				surface: "mcp-gateway",
				organizationId: null,
				actor: { authType: "user" },
			},
			{
				mode: "stateless",
				surface: "mcp-gateway",
				organizationId: REQUEST,
				actor: { authType: "user" },
			},
		]) {
			const { ctx, sources } = fixture({ runtime });
			await expect(runWork("checkpoint", ctx)).rejects.toThrow();
			expect(sources).toHaveLength(0);
		}
		const { ctx, sources } = fixture({
			runtime: {
				defined: true,
				code: "FORBIDDEN",
				status: 403,
				message: "Denied",
			},
		});
		await expect(runWork("checkpoint", ctx)).rejects.toThrow();
		expect(sources).toHaveLength(0);
	});
	test("separate chat selection queries its own Work only", async () => {
		const { ctx, sources } = fixture({
			binding: { ...binding, workItemId: ATTEMPT, contextSessionId: REQUEST },
			item: { workItem: { id: ATTEMPT, projectId: PROJECT, orgId: ORG } },
			page: {
				data: [],
				nextCursor: null,
				hasMore: false,
				observedAt: "2026-10-03T10:00:00Z",
			},
		});
		const result = await capture("checkpoint", ctx);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.out[0]!).chatId).toBe(REQUEST);
		expect(sources.join("\n")).not.toContain(ITEM);
	});
	test("rejects absent chat identity before network", async () => {
		const { ctx, sources } = fixture();
		ctx.resolveContext = () => ({ ...binding, contextSessionId: undefined });
		await expect(runWork("checkpoint", ctx)).rejects.toThrow(
			"selected for this chat",
		);
		expect(sources).toHaveLength(0);
	});
	test("does not inherit a governed worktree marker just because chat identity is present", async () => {
		const { ctx, sources } = fixture();
		ctx.resolveContext = () => ({ ...binding, contextSource: "worktree" });
		await expect(runWork("checkpoint", ctx)).rejects.toThrow(
			"selected for this chat",
		);
		expect(sources).toHaveLength(0);
	});
	test("guidance interaction-get id syntax reads the canonical request without writes", async () => {
		const { ctx, sources } = makeContext();
		expect((await capture(`interaction-get ${REQUEST}`, ctx)).code).toBe(0);
		expect(sources).toHaveLength(1);
		expect(sources[0]).toContain("get_work_interaction");
		expect(sources[0]).toContain(`"requestId":"${REQUEST}"`);
	});
	test("rejects wrong or unavailable effective gateway and organization", async () => {
		for (const field of ["mcpUrl"] as const) {
			const { ctx, sources } = fixture();
			ctx[field] = undefined;
			await expect(runWork("checkpoint", ctx)).rejects.toThrow("correlate");
			expect(sources).toHaveLength(0);
		}
		const { ctx, sources } = fixture({
			gateway: "https://other.mcp.tedix.dev/mcp",
		});
		await expect(runWork("checkpoint", ctx)).rejects.toThrow("correlate");
		expect(sources).toHaveLength(0);
	});
	test("rejects canonical Work project or tenant mismatch before inbox", async () => {
		for (const item of [
			{ id: ITEM, projectId: REQUEST, orgId: ORG },
			{ id: ITEM, projectId: PROJECT, orgId: REQUEST },
		]) {
			const { ctx, sources } = fixture({ item: { workItem: item } });
			await expect(runWork("checkpoint", ctx)).rejects.toThrow("mismatch");
			expect(sources).toHaveLength(1);
		}
	});
	test("never renders errors or malformed pages as an empty successful inbox", async () => {
		const { ctx } = fixture({
			page: {
				defined: true,
				code: "FORBIDDEN",
				status: 403,
				message: "Denied",
			},
		});
		const result = await capture("checkpoint", ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		const malformed = fixture({ page: { data: [], addedByServer: true } });
		const refused = await capture("checkpoint", malformed.ctx);
		expect(refused.code).toBe(WORK_EXIT_FAIL);
		expect([...refused.out, ...refused.err].join(" ")).toContain(
			"nextCursor is missing",
		);
	});
	test("does not make audit-only rows actionable and rejects cross-Work rows", async () => {
		const row = {
			canRespond: false,
			effectiveState: "open",
			request: { id: REQUEST, workItemId: ITEM, orgId: ORG },
		};
		const page = {
			data: [row],
			nextCursor: { at: "2026-10-03T09:59:00Z", id: REQUEST },
			hasMore: true,
			observedAt: "2026-10-03T10:00:00Z",
		};
		const { ctx } = fixture({ page });
		const result = await capture("checkpoint", ctx);
		const data = JSON.parse(result.out[0]!);
		expect(data.requests).toEqual([]);
		expect(data.hasMore).toBe(true);
		expect(data.nextCursor).toEqual(page.nextCursor);
		const wrong = fixture({
			page: {
				...page,
				data: [{ ...row, request: { ...row.request, workItemId: ATTEMPT } }],
			},
		});
		await expect(runWork("checkpoint", wrong.ctx)).rejects.toThrow(
			"another Work",
		);
	});
	test("bounds prompt output and explicitly preserves incompleteness", async () => {
		const { ctx } = fixture({
			page: {
				data: [
					{
						canRespond: true,
						effectiveState: "open",
						request: {
							id: REQUEST,
							workItemId: ITEM,
							orgId: ORG,
							version: 1,
							subject: "Finding",
							prompt: "x".repeat(1200),
							promptComplete: true,
						},
					},
				],
				nextCursor: null,
				hasMore: false,
				observedAt: "2026-10-03T10:00:00Z",
			},
		});
		const data = JSON.parse((await capture("checkpoint", ctx)).out[0]!);
		expect(data.requests[0].prompt.length).toBe(800);
		expect(data.requests[0].promptComplete).toBe(false);
	});
});

describe("heartbeat watch credential revocation", () => {
	const inactive = () => {
		throw new Error(
			'MCP error 403: {"error":"external_agent_inactive","message":"External-agent credential is no longer active."}',
		);
	};
	function watchContext(respond: (call: number, now: number) => unknown) {
		let now = 0,
			calls = 0;
		const { ctx, sources } = makeContext({ watch: 100 }, ATTEMPT, () =>
			respond(++calls, now),
		);
		ctx.heartbeatClock = {
			now: () => now,
			wait: async (ms) => {
				now += ms;
			},
		};
		const discarded: number[] = [];
		ctx.discardCredential = () => discarded.push(calls);
		return { ctx, sources, discarded };
	}
	// A 90 s lease renews every third of its remaining time: the 30 s cadence
	// these tests were written against.
	const renewed = (now: number) => ({
		expiresAt: new Date(now + 90_000).toISOString(),
	});

	test("drops a revoked credential once and keeps renewing the same Attempt", async () => {
		const { ctx, sources, discarded } = watchContext((call, now) =>
			call === 2 || call === 4 ? inactive() : renewed(now),
		);
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(0);
		// Each rejection, even non-consecutive ones, renews once after a success.
		expect(discarded).toEqual([2, 4]);
		for (const source of sources) {
			expect(source).toContain(ATTEMPT);
			expect(source).not.toContain("start_work_item_attempt");
		}
	});

	test("stops on a second consecutive inactive rejection instead of retrying it", async () => {
		const { ctx, sources, discarded } = watchContext((call, now) =>
			call === 1 ? renewed(now) : inactive(),
		);
		const out = await capture(`heartbeat ${ITEM}`, ctx);
		expect(out.code).toBe(WORK_EXIT_FAIL);
		expect(discarded).toEqual([2]);
		expect(sources).toHaveLength(3);
	});

	test.each(["external_agent_inactive"])(
		"renews a one-shot heartbeat once after %s with the same Attempt",
		async (code) => {
			const oneShot = watchContext((call, now) => {
				if (call === 1) throw new Error(`MCP tools/call error: ${code}`);
				return renewed(now);
			});
			oneShot.ctx.work.watch = undefined;
			expect((await capture(`heartbeat ${ITEM}`, oneShot.ctx)).code).toBe(0);
			expect(oneShot.discarded).toEqual([1]);
			expect(oneShot.sources).toHaveLength(2);
			for (const source of oneShot.sources) expect(source).toContain(ATTEMPT);
		},
	);

	test("replays an hour of heartbeats with inactive credentials every five minutes", async () => {
		let now = 0;
		let rejectedAt = -1;
		const discarded: number[] = [];
		const { ctx, sources } = makeContext({ watch: 3600 }, ATTEMPT, () => {
			if (now > 0 && now % 300_000 === 0 && rejectedAt !== now) {
				rejectedAt = now;
				throw new Error('MCP tools/call error: "external_agent_inactive"');
			}
			return { expiresAt: new Date(now + 90_000).toISOString() };
		});
		ctx.heartbeatClock = {
			now: () => now,
			wait: async (ms) => {
				now += ms;
			},
		};
		ctx.discardCredential = () => discarded.push(now);
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(0);
		expect(now).toBe(3_600_000);
		expect(discarded).toEqual(
			Array.from({ length: 11 }, (_, i) => (i + 1) * 300_000),
		);
		expect(sources).toHaveLength(131);
		for (const source of sources) {
			expect(source).toContain("heartbeat_work_item_attempt");
			expect(source).toContain(ATTEMPT);
		}
	});

	test("stops a human grant rejection without retrying a machine exchange", async () => {
		const oneShot = watchContext(() => {
			throw new Error("human_mcp_grant_invalid");
		});
		oneShot.ctx.work.watch = undefined;
		expect((await capture(`heartbeat ${ITEM}`, oneShot.ctx)).code).toBe(
			WORK_EXIT_FAIL,
		);
		expect(oneShot.discarded).toEqual([]);
		expect(oneShot.sources).toHaveLength(1);
	});

	test("does not renew a login without an external-agent credential cache", async () => {
		const login = watchContext((call, now) =>
			call === 1 ? renewed(now) : inactive(),
		);
		login.ctx.discardCredential = undefined;
		expect((await capture(`heartbeat ${ITEM}`, login.ctx)).code).toBe(
			WORK_EXIT_FAIL,
		);
		expect(login.sources).toHaveLength(2);
	});
});

describe("heartbeat watch rate-pressure recovery", () => {
	function rate(status = 429, retryAfter?: number) {
		return {
			code: "TOO_MANY_REQUESTS",
			status,
			message: "Rate limit exceeded",
			...(retryAfter !== undefined ? { retryAfter } : {}),
		};
	}
	test("recovers after explicit denial using the original fence and server retry hint", async () => {
		let now = 0,
			calls = 0;
		const waits: number[] = [];
		const { ctx, sources } = makeContext({ watch: 200 }, ATTEMPT, () =>
			++calls === 2
				? rate(429, 60)
				: { expiresAt: new Date(now + 150_000).toISOString() },
		);
		ctx.heartbeatClock = {
			now: () => now,
			wait: async (ms) => {
				waits.push(ms);
				now += ms;
			},
		};
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(0);
		expect(waits).toEqual([50_000, 60_000, 50_000, 40_000]);
		expect(sources).toHaveLength(4);
		for (const source of sources) {
			expect(source).toContain(ATTEMPT);
			expect(source).not.toContain("start_work_item_attempt");
		}
	});
	test("thrown tool denials cool down progressively without extending the horizon", async () => {
		let now = 0,
			calls = 0;
		const waits: number[] = [];
		const { ctx, sources } = makeContext({ watch: 90 }, ATTEMPT, () => {
			if (++calls > 1)
				throw new Error(
					"Tool rate limit exceeded. No side effect was executed.",
				);
			return { expiresAt: new Date(now + 90_000).toISOString() };
		});
		ctx.heartbeatClock = {
			now: () => now,
			wait: async (ms) => {
				waits.push(ms);
				now += ms;
			},
		};
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(WORK_EXIT_FAIL);
		expect(waits).toEqual([30_000, 5_000, 10_000, 20_000]);
		expect(now).toBe(65_000);
		expect(sources).toHaveLength(5);
	});
	test.each(["horizon", "lease"])(
		"refuses a retry hint beyond the confirmed %s boundary",
		async (boundary) => {
			let now = 0,
				calls = 0;
			const { ctx, sources } = makeContext(
				{ watch: boundary === "horizon" ? 60 : 600 },
				ATTEMPT,
				() =>
					++calls === 1
						? {
								expiresAt: new Date(
									boundary === "lease" ? 60_000 : 90_000,
								).toISOString(),
							}
						: rate(429, 120),
			);
			ctx.heartbeatClock = {
				now: () => now,
				wait: async (ms) => {
					now += ms;
				},
			};
			expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(
				WORK_EXIT_FAIL,
			);
			expect(sources).toHaveLength(2);
			expect(now).toBeLessThan(60_000);
		},
	);
	test("does not guess a lease or retry one-shot heartbeats", async () => {
		for (const watch of [undefined, 60]) {
			const { ctx, sources } = makeContext({ watch }, ATTEMPT, () =>
				rate(429, 5),
			);
			expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(
				WORK_EXIT_FAIL,
			);
			expect(sources).toHaveLength(1);
		}
	});
	test("rate-limit recovery keeps the admitted Attempt when the local cache changes", async () => {
		let now = 0,
			calls = 0;
		const { ctx, sources, attemptStore } = makeContext(
			{ watch: 40 },
			ATTEMPT,
			() =>
				++calls === 2
					? rate()
					: { expiresAt: new Date(now + 90_000).toISOString() },
		);
		const key = {
			workspace: "test",
			actor: "credential",
			agentSession: ctx.work.session!,
			workItemId: ITEM,
		};
		ctx.heartbeatClock = {
			now: () => now,
			wait: async (ms) => {
				now += ms;
				if (calls === 2) attemptStore.set(key, "replacement");
			},
		};
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(0);
		expect(sources).toHaveLength(3);
		for (const source of sources) expect(source).toContain(ATTEMPT);
		expect(attemptStore.get(key)).toBe("replacement");
	});
	test.each([
		["HTTP 503", { code: "SERVICE_UNAVAILABLE", status: 503, message: "down" }],
		["a call timeout", new Error("Native call deadline elapsed")],
		[
			"a dropped socket",
			Object.assign(
				new Error(
					"read ECONNRESET: The socket connection was closed unexpectedly",
				),
				{ code: "ECONNRESET" },
			),
		],
		[
			"a coded timeout",
			Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
		],
	])("retries %s after a confirmed renewal", async (_label, failure) => {
		let now = 0,
			calls = 0;
		const waits: number[] = [];
		const { ctx, sources } = makeContext({ watch: 100 }, ATTEMPT, () => {
			if (++calls !== 2)
				return { expiresAt: new Date(now + 90_000).toISOString() };
			if (failure instanceof Error) throw failure;
			return failure;
		});
		ctx.heartbeatClock = {
			now: () => now,
			wait: async (ms) => {
				waits.push(ms);
				now += ms;
			},
		};
		const result = await capture(`heartbeat ${ITEM}`, ctx);
		expect(result.code).toBe(0);
		expect(waits).toEqual([30_000, 5_000, 30_000, 30_000, 5_000]);
		expect(sources).toHaveLength(5);
		expect(result.err.join("\n")).toContain("reached its 100 s horizon");
	});
	test.each([403, 409])(
		"does not retry non-rate HTTP%s after a confirmed renewal",
		async (status) => {
			let now = 0,
				calls = 0;
			const { ctx, sources } = makeContext({ watch: 90 }, ATTEMPT, () =>
				++calls === 1
					? { expiresAt: new Date(now + 90_000).toISOString() }
					: { code: "REJECTED", status, message: "failure" },
			);
			ctx.heartbeatClock = {
				now: () => now,
				wait: async (ms) => {
					now += ms;
				},
			};
			expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(
				WORK_EXIT_FAIL,
			);
			expect(sources).toHaveLength(2);
		},
	);
	test("rechecks confirmed lease after a delayed cooldown and preserves structured hint", async () => {
		let now = 0,
			calls = 0;
		const { ctx, sources } = makeContext({ watch: 600 }, ATTEMPT, () =>
			++calls === 1
				? { expiresAt: new Date(300_000).toISOString() }
				: rate(429, 5),
		);
		ctx.heartbeatClock = {
			now: () => now,
			wait: async (ms) => {
				now += calls === 2 ? 300_000 : ms;
			},
		};
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(WORK_EXIT_FAIL);
		expect(sources).toHaveLength(2);
		expect(
			boardErrorFromValue({
				ok: false,
				error: "Rate limit exceeded",
				status: 429,
				retryAfter: 600,
			}),
		).toMatchObject({ status: 429, retryAfter: 600 });
	});
});

/** Exercise the command dispatcher through the real modern JSON-RPC transport. */
function modernContext(
	work: WorkOptions = {},
	response?: (source: string) => unknown,
	discoveryCache?: DiscoveryCache,
) {
	const fixture = makeContext(work, ATTEMPT, response);
	const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
	const wire: Array<{
		method: string;
		name?: string;
		args?: Record<string, unknown>;
	}> = [];
	const fetch: NonNullable<TedixHomeClientOptions["fetch"]> = async (
		_url,
		init,
	) => {
		const request = JSON.parse(String(init?.body));
		wire.push({
			method: request.method,
			name: request.params?.name,
			args: request.params?.arguments,
		});
		const result =
			request.method === "server/discover"
				? { supportedVersions: ["2026-07-28"], capabilities: {} }
				: {
						resultType: "complete",
						content: [],
						structuredContent: await invoke(
							request.params.name,
							request.params.arguments,
							{},
						),
					};
		return Response.json({ jsonrpc: "2.0", id: request.id, result });
	};
	const client = new TedixHomeClient({
		discoveryCache,
		url: fixture.ctx.mcpUrl!,
		headers: { Authorization: "Bearer fictional-fixture" },
		timeoutMs: 60_000,
		fetch,
	});
	fixture.ctx.client = client;
	return { ...fixture, wire, client, fetch };
}

test("dispatcher renews the same Attempt in-process during a shared gateway cooldown", async () => {
	const url = "https://heartbeat.example.test/mcp";
	const cooldown = fileGatewayCooldown();
	cooldown.extend(url, Date.now() + 120_000);
	expect(cooldown.read(url)).toBeGreaterThan(Date.now());
	const expiry = { expiresAt: new Date(Date.now() + 300_000).toISOString() };
	const fixture = modernContext({}, () => expiry);
	const receipt = {
		attemptId: ATTEMPT,
		itemId: ITEM,
		session: fixture.ctx.work.session!,
		executorKey: "fictional-agent",
	};
	let authCalls = 0;
	const renew = createLaneHeartbeat(
		["--workspace", "test", "--organization", "org_fixture"],
		{
			auth: async ({ workspace, organization, sessionKey, selector }) => {
				authCalls++;
				expect({ workspace, organization, sessionKey, selector }).toEqual({
					workspace: "test",
					organization: "org_fixture",
					sessionKey: receipt.session,
					selector: receipt.executorKey,
				});
				return {
					headers: { Authorization: "Bearer fictional-dispatcher" },
					mcpUrl: url,
					source: "external-agent:fictional-agent",
				};
			},
			fetch: (target, init) => {
				expect(String(target)).toBe(url);
				expect(new Headers(init?.headers).get("Authorization")).toBe(
					"Bearer fictional-dispatcher",
				);
				return fixture.fetch(target, init);
			},
		},
	);
	const first = renew(receipt);
	expect(renew({ ...receipt })).toBe(first);
	expect(await first).toEqual(expiry);
	fileDiscoveryCache().forget(url);
	expect(await renew(receipt)).toEqual(expiry);
	expect(cooldown.read(url)).toBeGreaterThan(Date.now());
	expect(authCalls).toBe(1);
	expect(
		fixture.wire.filter((request) => request.method === "server/discover"),
	).toHaveLength(1);
	expect(fixture.sources).toEqual(
		Array(2).fill(
			`work.heartbeat_work_item_attempt(${JSON.stringify({ id: ITEM, attemptId: ATTEMPT })})`,
		),
	);
	await expect(renew(receipt)).resolves.toEqual(expiry);
	expect(fixture.sources).toHaveLength(3);
	Object.assign(receipt, { estimatedCostUsd: 0.125 });
	await expect(renew(receipt)).resolves.toEqual(expiry);
	expect(fixture.sources.at(-1)).toBe(
		`work.heartbeat_work_item_attempt(${JSON.stringify({ id: ITEM, attemptId: ATTEMPT, costMicros: 125_000 })})`,
	);
});

describe("native Work bootstrap cache", () => {
	function memoryCache() {
		const entries = new Map<string, NativeBootstrapEntry>();
		const cache: NativeBootstrapCache = {
			read: (key) => entries.get(key),
			write: (key, entry) => void entries.set(key, entry),
			forget: (key) => void entries.delete(key),
		};
		return { cache, entries };
	}
	const names = (calls: Array<{ name: string }>) => calls.map((c) => c.name);

	test("a later read skips get_info and reuses the resolved tool's answer", async () => {
		const { cache } = memoryCache();
		const fixture = makeContext({}, undefined, () => ({ data: [] }));
		fixture.ctx.bootstrapCache = cache;
		expect((await capture("interaction-undelivered", fixture.ctx)).code).toBe(
			0,
		);
		expect(names(fixture.nativeCalls)).toEqual([
			"get_info",
			"catalog_search",
			"catalog_describe",
			"configured_work__list_undelivered_work_interaction_responses",
		]);
		fixture.nativeCalls.length = 0;
		expect((await capture("interaction-undelivered", fixture.ctx)).code).toBe(
			0,
		);
		expect(names(fixture.nativeCalls)).toEqual([
			"configured_work__list_undelivered_work_interaction_responses",
		]);
	});

	test("concurrent commands retain both resolutions instead of repeating catalog reads", async () => {
		const { cache } = memoryCache();
		const fixture = makeContext({}, undefined, () => ({ data: [] }));
		fixture.ctx.bootstrapCache = cache;
		await callConfiguredNativeTool(fixture.ctx, "work.list_work_items", {});
		fixture.nativeCalls.length = 0;
		const callables = [
			"work.list_work_item_attempts",
			"dispatcher.get_runner_rules",
		];
		await Promise.all(
			callables.map((callable) =>
				callConfiguredNativeTool({ ...fixture.ctx }, callable, {}),
			),
		);
		fixture.nativeCalls.length = 0;
		await Promise.all(
			callables.map((callable) =>
				callConfiguredNativeTool({ ...fixture.ctx }, callable, {}),
			),
		);
		expect(names(fixture.nativeCalls)).toEqual([
			"configured_work__list_work_item_attempts",
			"configured_dispatcher__get_runner_rules",
		]);
	});

	test("a stale cached tool name is discarded and the resolved tool is called", async () => {
		const { cache, entries } = memoryCache();
		const fixture = makeContext({}, undefined, () => ({ data: [] }));
		fixture.ctx.bootstrapCache = cache;
		expect((await capture("interaction-undelivered", fixture.ctx)).code).toBe(
			0,
		);
		for (const entry of entries.values())
			entry.tools["work.list_undelivered_work_interaction_responses"] =
				"configured_retired";
		fixture.nativeCalls.length = 0;
		expect((await capture("interaction-undelivered", fixture.ctx)).code).toBe(
			0,
		);
		expect(names(fixture.nativeCalls)).not.toContain("configured_retired");
		expect(names(fixture.nativeCalls).at(-1)).toBe(
			"configured_work__list_undelivered_work_interaction_responses",
		);
	});

	test("fresh command contexts reuse disk descriptors: 3 requests become 1", async () => {
		const dir = mkdtempSync(join(tmpdir(), "work-descriptor-count-"));
		const fixture = modernContext(
			{},
			() => ({ data: [] }),
			fileDiscoveryCache({ configDir: dir }),
		);
		try {
			for (const expected of [5, 1, 1]) {
				fixture.ctx.bootstrapCache = fileNativeBootstrapCache({
					configDir: dir,
				});
				fixture.wire.length = 0;
				expect(
					(await capture("interaction-undelivered", { ...fixture.ctx })).code,
				).toBe(0);
				expect(fixture.wire).toHaveLength(expected);
			}
			// A bootstrap-only cache reproduces the pre-change discovery cost.
			const disk = fileNativeBootstrapCache({ configDir: dir });
			const bootstrapOnly: NativeBootstrapCache = {
				...disk,
				read(key) {
					const entry = disk.read(key);
					return entry ? { ...entry, resolutions: {} } : undefined;
				},
			};
			fixture.wire.length = 0;
			expect(
				(
					await capture("interaction-undelivered", {
						...fixture.ctx,
						bootstrapCache: bootstrapOnly,
					})
				).code,
			).toBe(0);
			expect(fixture.wire).toHaveLength(3);
		} finally {
			await fixture.client.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("expired descriptors and changed catalog hashes force discovery", async () => {
		for (const change of ["ttl", "hash"]) {
			const { cache, entries } = memoryCache();
			const fixture = makeContext({}, undefined, () => ({ data: [] }));
			fixture.ctx.bootstrapCache = cache;
			await capture("interaction-undelivered", fixture.ctx);
			for (const entry of entries.values()) {
				if (change === "ttl") {
					for (const resolution of Object.values(entry.resolutions!))
						resolution.at -= NATIVE_DESCRIPTOR_CACHE_TTL_MS;
				} else {
					const catalog = entry.bootstrap.nativeCatalog as {
						search: { schemaFreshness: { sourceHash: string } };
					};
					catalog.search.schemaFreshness.sourceHash = "new-catalog-hash";
				}
			}
			fixture.nativeCalls.length = 0;
			expect((await capture("interaction-undelivered", fixture.ctx)).code).toBe(
				0,
			);
			expect(names(fixture.nativeCalls)).toEqual([
				"catalog_search",
				"catalog_describe",
				"configured_work__list_undelivered_work_interaction_responses",
			]);
		}
	});

	test("schema 4xx invalidates a mutation descriptor without replaying the write", async () => {
		const { cache } = memoryCache();
		let refusal = false;
		const fixture = makeContext({}, undefined, () =>
			refusal
				? {
						code: "BAD_REQUEST",
						status: 400,
						defined: true,
						message: "schema changed",
					}
				: { id: ITEM },
		);
		fixture.ctx.bootstrapCache = cache;
		const invoke = () =>
			callConfiguredNativeTool(fixture.ctx, "work.accept_work_item", {
				id: ITEM,
			});
		await invoke();
		refusal = true;
		fixture.nativeCalls.length = 0;
		await expect(invoke()).rejects.toThrow("schema changed");
		expect(names(fixture.nativeCalls)).toEqual([
			"configured_work__accept_work_item",
		]);
		refusal = false;
		fixture.nativeCalls.length = 0;
		await invoke();
		expect(names(fixture.nativeCalls)).toEqual([
			"catalog_search",
			"catalog_describe",
			"configured_work__accept_work_item",
		]);
	});

	test("profile and selected organization each fence descriptors", async () => {
		const { cache } = memoryCache();
		const fixture = makeContext({}, undefined, () => ({ data: [] }));
		fixture.ctx.bootstrapCache = cache;
		for (const nativeCacheScope of [
			"profile-a|org-a",
			"profile-a|org-b",
			"profile-b|org-a",
		]) {
			fixture.nativeCalls.length = 0;
			expect(
				(
					await capture("interaction-undelivered", {
						...fixture.ctx,
						nativeCacheScope,
					})
				).code,
			).toBe(0);
			expect(names(fixture.nativeCalls)).toContain("get_info");
		}
	});

	test("a cached bootstrap that fails to resolve is refetched once", async () => {
		const { cache, entries } = memoryCache();
		const fixture = makeContext({}, undefined, () => ({ data: [] }));
		fixture.ctx.bootstrapCache = cache;
		expect((await capture("interaction-undelivered", fixture.ctx)).code).toBe(
			0,
		);
		for (const entry of entries.values()) {
			const catalog = entry.bootstrap.nativeCatalog as {
				search: { name: string };
			};
			catalog.search = { ...catalog.search, name: "catalog_retired" };
		}
		fixture.nativeCalls.length = 0;
		expect((await capture("interaction-undelivered", fixture.ctx)).code).toBe(
			0,
		);
		expect(names(fixture.nativeCalls)).toContain("get_info");
	});
});

describe("native Work transport", () => {
	test("uses returned configured names on the modern protocol and preserves full interaction delivery", async () => {
		for (const delivery of ["auto", "review"]) {
			const complete = {
				request: { id: ITEM },
				draft: {
					delivery,
					body: "complete draft",
					metadata: { nested: { kept: true } },
				},
				responses: { data: [] },
			};
			const fixture = modernContext({}, () => complete);
			const result = await capture(`interaction-get ${ITEM}`, fixture.ctx);
			expect(result.code).toBe(0);
			expect(JSON.parse(result.out[0]!)).toEqual(complete);
			expect(fixture.wire.map((r) => r.method)).toEqual([
				"server/discover",
				"tools/call",
				"tools/call",
				"tools/call",
				"tools/call",
			]);
			expect(fixture.wire.filter((r) => r.name).map((r) => r.name)).toEqual([
				"get_info",
				"catalog_search",
				"catalog_describe",
				"configured_work__get_work_interaction",
			]);
			expect(fixture.wire.some((r) => r.name === "code")).toBe(false);
			const before = fixture.wire.length;
			const next = await capture(`interaction-get ${ITEM}`, fixture.ctx);
			expect(next.code).toBe(0);
			expect(fixture.wire.slice(before).map((r) => r.method)).toEqual([
				"server/discover",
				"tools/call",
				"tools/call",
				"tools/call",
				"tools/call",
			]);
			await fixture.client.close();
		}
	});
	test("follows a live schema newer than the bundled contract and names a rejected field", async () => {
		const liveInput = (...fields: string[]) => ({
			type: "object",
			properties: {
				...Object.fromEntries(fields.map((field) => [field, {}])),
				id: { type: "string" },
				addedByServer: { type: "string" },
			},
			required: fields,
			additionalProperties: false,
		});
		const scenarios = {
			"added-fields": {},
			"removed-input": {
				parameters: liveInput("id"),
				refusal:
					"the server does not accept acceptanceContract. The server's tool may be newer than this CLI; run `tedix update`",
			},
			"required-input": {
				parameters: liveInput("id", "acceptanceContract", "reviewer"),
				refusal: "the server requires reviewer",
			},
			"wrong-source-ref": {
				sourceRef: "workItems/create",
				refusal: "is not generated from workItems/accept",
			},
			"wrong-source": { source: "manual", refusal: "cannot be verified" },
			"invalid-date": {
				toolUpdatedAt: "invalid",
				refusal: "cannot be verified",
			},
		} as Record<
			string,
			{
				parameters?: unknown;
				source?: string;
				sourceRef?: string;
				toolUpdatedAt?: string;
				refusal?: string;
			}
		>;
		for (const [scenario, live] of Object.entries(scenarios)) {
			const fixture = makeContext(
				{ doneWhen: "An exact result" },
				undefined,
				() => ({ id: ITEM, addedByServer: "triaged" }),
			);
			const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
			fixture.ctx.client.callTool = (async (
				name: string,
				args: Record<string, unknown>,
				options: unknown,
			) => {
				const result = (await invoke(name, args, options as never)) as Record<
					string,
					unknown
				>;
				const row =
					name === "catalog_search"
						? (result.results as Array<Record<string, unknown>>)[0]!
						: result;
				if (name !== "catalog_search" && name !== "catalog_describe")
					return result;
				const freshness = {
					...(row.native as { schemaFreshness: Record<string, unknown> })
						.schemaFreshness,
					...(live.source ? { source: live.source } : {}),
					...(live.sourceRef ? { sourceRef: live.sourceRef } : {}),
				};
				row.native = { ...(row.native as object), schemaFreshness: freshness };
				if (name === "catalog_search")
					row.outputSchema = {
						type: "object",
						properties: {
							id: { type: "string" },
							addedByServer: { type: "string" },
						},
						required: ["id", "addedByServer"],
						additionalProperties: false,
					};
				else {
					row.parameters =
						live.parameters ?? liveInput("id", "acceptanceContract");
					row.schemaFreshness = {
						...freshness,
						// The row was saved after its schema sync, as in production.
						toolUpdatedAt: live.toolUpdatedAt ?? "2026-11-15T00:00:00Z",
					};
				}
				return result;
			}) as TedixHomeClient["callTool"];
			const result = await capture(`accept ${ITEM}`, fixture.ctx);
			const printed = [...result.out, ...result.err].join(" ");
			expect(printed).not.toContain("schema is stale");
			if (live.refusal) {
				expect([scenario, result.code]).toEqual([scenario, WORK_EXIT_FAIL]);
				expect(printed).toContain(live.refusal);
				expect(fixture.sources).toEqual([]);
			} else {
				expect(result.err).toEqual([]);
				expect(result.code).toBe(0);
				expect(fixture.sources).toHaveLength(1);
			}
		}
	});
	describe("read projections from a server newer than this CLI", () => {
		const at = "2026-11-15T10:00:00.000Z";
		const cursor = { at, id: ATTEMPT };
		// callable, input, response, a field the CLI reads
		const reads: Array<
			[string, Record<string, unknown>, unknown, Array<string | number>]
		> = [
			[
				"work.list_work_item_cli_rows",
				{ view: "board", limit: 50 },
				{
					data: [
						{
							id: ITEM,
							title: "Example",
							activeAttempt: { agentSession: null, executorId: "codex-1" },
						},
					],
				},
				["data", 0, "title"],
			],
			[
				"work.get_work_item_checkpoint",
				{ id: ITEM },
				{ id: ITEM, projectId: null, orgId: TEST_ORG },
				["orgId"],
			],
			[
				"work.list_work_attempt_cli_rows",
				{ id: ITEM },
				{
					data: [
						{
							id: ATTEMPT,
							attemptNumber: 1,
							runtimeState: "finished",
							outcome: "succeeded",
							executorType: "external_agent",
							executorId: "codex-1",
							startedAt: at,
							heartbeatAt: at,
						},
					],
					nextCursor: cursor,
				},
				["data", 0, "executorId"],
			],
			[
				"work.list_work_evidence_cli_rows",
				{ id: ITEM },
				{
					data: [
						{
							id: ATTEMPT,
							claimKey: "tests",
							kind: "test_report",
							disposition: "pending",
							uri: "artifact://tests",
						},
					],
					nextCursor: cursor,
				},
				["data", 0, "claimKey"],
			],
			[
				"work.list_work_event_cli_rows",
				{ id: ITEM },
				{
					data: [
						{
							sequence: 4,
							id: ATTEMPT,
							eventType: "evidence_reviewed",
							actorType: "tedi",
							actorId: "cto-1",
							attemptId: null,
							occurredAt: at,
						},
					],
					next: 4,
				},
				["events", 0, "sequence"],
			],
			[
				"work.list_work_interaction_cli_rows",
				{ workItemId: ITEM, states: ["open"], limit: 5 },
				{
					data: [
						{
							canRespond: true,
							effectiveState: "open",
							request: {
								id: ATTEMPT,
								workItemId: ITEM,
								orgId: TEST_ORG,
								prompt: "Approve?",
								promptComplete: true,
							},
						},
					],
					nextCursor: cursor,
					hasMore: true,
					observedAt: at,
				},
				["data", 0, "request", "subject"],
			],
			[
				"agent.triage_agent_turn",
				{ text: "Fictional turn" },
				{
					status: "ok",
					urgency: "later",
					labels: {},
					urgentLabels: [],
					model: "fixture",
					policyVersion: 1,
					latencyMs: 1,
				},
				["urgency"],
			],
			[
				"agent.label_agent_reply",
				{ turnText: "Fictional turn", replyText: "yes" },
				{ status: "ok", label: "approve", p: 0.9, model: "fixture" },
				["label"],
			],
			[
				"agent.request_agent_reply_draft",
				{ requestId: ITEM },
				{ status: "queued" },
				["status"],
			],
		];
		/** Add a field no released CLI knows to every object in the response. */
		const withAddedFields = (value: unknown, key?: string): unknown =>
			Array.isArray(value)
				? value.map((entry) => withAddedFields(entry))
				: // `labels` is an open map of numbers, not a fixed shape.
					typeof value === "object" && value !== null && key !== "labels"
					? {
							...Object.fromEntries(
								Object.entries(value).map(([name, entry]) => [
									name,
									withAddedFields(entry, name),
								]),
							),
							addedByServer: { since: "next release" },
						}
					: value;
		const read = (
			[callable, input, response]: (typeof reads)[number],
			change: (value: Record<string, unknown>) => unknown,
		) => {
			const fixture = makeContext({}, undefined, () => response);
			const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
			fixture.ctx.client.callTool = (async (
				name: string,
				args: Record<string, unknown>,
				options: unknown,
			) => {
				const result = await invoke(name, args, options as never);
				return name.startsWith("configured_")
					? change(structuredClone(result) as Record<string, unknown>)
					: result;
			}) as TedixHomeClient["callTool"];
			return callConfiguredNativeTool(fixture.ctx, callable, input);
		};

		const named = reads.map((row) => [row[0], row] as const);
		test.each(named)("%s ignores fields the server added", async (_, row) => {
			const plain = await read(row, (value) => value);
			const added = (await read(row, (value) =>
				withAddedFields(value),
			)) as Record<string, unknown>;
			expect(added.addedByServer).toBeDefined();
			expect(added).toEqual(withAddedFields(plain) as Record<string, unknown>);
		});

		test.each(named)(
			"%s refuses a response without a field the CLI reads",
			async (_, row) => {
				const path = row[3];
				for (const change of [
					(holder: Record<string, unknown>, key: string | number) =>
						delete holder[key],
					(holder: Record<string, unknown>, key: string | number) =>
						(holder[key] = { retyped: true }),
				]) {
					const call = read(row, (value) => {
						const holder = path
							.slice(0, -1)
							.reduce<unknown>(
								(current, key) => (current as Record<string, unknown>)[key],
								value,
							) as Record<string, unknown>;
						change(holder, path.at(-1)!);
						return withAddedFields(value);
					});
					await expect(call).rejects.toThrow(
						`The ${row[0]} response is not what this CLI expects: ${path.join(".")}`,
					);
					await expect(call).rejects.toThrow("run `tedix update`");
				}
			},
		);

		test("ignores a field the live output schema has not synced yet", async () => {
			const liveOutput = {
				type: "object",
				properties: { id: { type: "string" } },
				required: ["id"],
				additionalProperties: false,
			};
			for (const [response, refusal] of [
				[{ id: ITEM, addedByServer: true }, undefined],
				[
					{ addedByServer: true },
					"the work.get_work_items_by_id response is not what this CLI expects: id is missing",
				],
			] as const) {
				const fixture = makeContext({}, undefined, () => response);
				const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
				fixture.ctx.client.callTool = (async (
					name: string,
					args: Record<string, unknown>,
					options: unknown,
				) => {
					const result = (await invoke(name, args, options as never)) as {
						results: Array<Record<string, unknown>>;
					};
					if (name === "catalog_search")
						result.results[0]!.outputSchema = liveOutput;
					return result;
				}) as TedixHomeClient["callTool"];
				const call = callConfiguredNativeTool(
					fixture.ctx,
					"work.get_work_items_by_id",
					{ id: ITEM },
				);
				if (refusal) await expect(call).rejects.toThrow(refusal);
				else expect(await call).toEqual(response);
			}
		});
	});
	test("rejects missing, denied, ambiguous, stale and redirected descriptors before writes", async () => {
		for (const scenario of [
			"missing",
			"denied",
			"ambiguous",
			"stale",
			"redirect",
			"schema-change",
			"unsupported-input",
			"unsupported-output",
			"description-denied",
			"description-missing-authorization",
		]) {
			const fixture = makeContext({ doneWhen: "An exact result" });
			const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
			fixture.ctx.client.callTool = (async (
				name: string,
				args: Record<string, unknown>,
				options: unknown,
			) => {
				const result = (await invoke(name, args, options as never)) as Record<
					string,
					unknown
				>;
				if (name === "catalog_search") {
					const rows = result.results as Array<Record<string, unknown>>;
					const native = rows[0]!.native as Record<string, unknown>;
					if (scenario === "unsupported-output") delete rows[0]!.outputSchema;
					if (scenario === "missing") result.results = [];
					if (scenario === "ambiguous") result.results = [rows[0], rows[0]];
					if (scenario === "denied") native.authorized = false;
					if (scenario === "stale")
						(native.schemaFreshness as Record<string, unknown>).sourceHash =
							null;
					if (scenario === "redirect") native.endpoint = "workItems/create";
				}
				if (name === "catalog_describe") {
					if (scenario === "schema-change")
						(result.native as Record<string, unknown>).toolRowId = "changed";
					if (scenario === "unsupported-input")
						result.parameters = {
							type: "object",
							properties: { id: { type: "number" } },
							required: ["id"],
						};
					if (scenario === "description-denied") result.authorized = false;
					if (scenario === "description-missing-authorization")
						delete result.authorized;
				}
				return result;
			}) as TedixHomeClient["callTool"];
			expect((await capture(`accept ${ITEM}`, fixture.ctx)).code).toBe(
				WORK_EXIT_FAIL,
			);
			expect(fixture.sources).toEqual([]);
		}
	});
	test("fails closed for absent bootstrap, force-CodeMode, wrong org and anonymous actor", async () => {
		for (const scenario of [
			"null",
			"force",
			"org",
			"anonymous",
			"catalog-endpoint",
		]) {
			const fixture = makeContext({ doneWhen: "An exact result" });
			const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
			fixture.ctx.client.callTool = (async (
				name: string,
				args: Record<string, unknown>,
				options: unknown,
			) => {
				if (name !== "get_info") return invoke(name, args, options as never);
				const bootstrap = nativeBootstrapFixture();
				if (scenario === "null") return { ...bootstrap, nativeContext: null };
				if (scenario === "force")
					bootstrap.nativeContext.nativeTransportAvailable = false;
				if (scenario === "org") bootstrap.nativeContext.organizationId = ITEM;
				if (scenario === "anonymous")
					bootstrap.nativeContext.actor.authType = "anonymous";
				if (scenario === "catalog-endpoint")
					bootstrap.nativeCatalog.search.endpoint = "workItems/create";
				return bootstrap;
			}) as TedixHomeClient["callTool"];
			expect((await capture(`accept ${ITEM}`, fixture.ctx)).code).toBe(
				WORK_EXIT_FAIL,
			);
			expect(fixture.nativeCalls.map((c) => c.name)).not.toContain(
				"catalog_search",
			);
			expect(fixture.sources).toEqual([]);
		}
	});
	test("names the organization and the missing piece when bootstrap fails", async () => {
		const scenarios: Array<[string, string]> = [
			["unavailable", "list_work_item_cli_rows"],
			[
				"org",
				`organization mismatch: workspace test expects organization ${TEST_ORG}, but the gateway answered for ${ITEM}`,
			],
		];
		for (const [scenario, message] of scenarios) {
			const fixture = makeContext({ doneWhen: "An exact result" });
			const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
			fixture.ctx.client.callTool = (async (
				name: string,
				args: Record<string, unknown>,
				options: unknown,
			) => {
				if (name !== "get_info") return invoke(name, args, options as never);
				const bootstrap = nativeBootstrapFixture();
				if (scenario === "org") bootstrap.nativeContext.organizationId = ITEM;
				if (scenario === "unavailable")
					return {
						...bootstrap,
						nativeCatalog: {
							status: "unavailable",
							search: null,
							describe: null,
						},
					};
				return bootstrap;
			}) as TedixHomeClient["callTool"];
			const result = await capture(`accept ${ITEM}`, fixture.ctx);
			expect(result.code).toBe(WORK_EXIT_FAIL);
			const text = [...result.out, ...result.err].join("\n");
			expect(text).toContain(message);
			if (scenario === "unavailable")
				expect(text).toContain(
					`catalog unavailable for organization ${TEST_ORG}`,
				);
		}
	});
	test("explains missing-scope catalog rows instead of a generic refusal", async () => {
		const rows: Array<[Record<string, unknown>, string[]]> = [
			[
				{
					authorized: false,
					requiredScopes: ["mcp:work.write"],
					missingScopes: ["mcp:work.write"],
				},
				[
					"needs mcp:work.write",
					"missing mcp:work.write",
					"tedix login --workspace test",
				],
			],
			[{ authorized: false }, ["is not authorized for this login"]],
		];
		for (const [patch, expected] of rows) {
			const fixture = makeContext({ doneWhen: "An exact result" });
			const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
			fixture.ctx.client.callTool = (async (
				name: string,
				args: Record<string, unknown>,
				options: unknown,
			) => {
				const result = (await invoke(name, args, options as never)) as any;
				if (name === "catalog_search") Object.assign(result.results[0], patch);
				return result;
			}) as TedixHomeClient["callTool"];
			const result = await capture(`accept ${ITEM}`, fixture.ctx);
			expect(result.code).toBe(WORK_EXIT_FAIL);
			const text = [...result.out, ...result.err].join("\n");
			for (const fragment of expected) expect(text).toContain(fragment);
			expect(fixture.sources).toEqual([]);
		}
	});
	test("captures the carrier before bootstrap awaits and binds one nonrenewing deadline", async () => {
		const fixture = makeContext({ doneWhen: "Original result" });
		const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
		fixture.ctx.client.callTool = (async (
			name: string,
			args: Record<string, unknown>,
			options: unknown,
		) => {
			if (name === "get_info") {
				fixture.ctx.work.doneWhen = "Changed";
				fixture.ctx.work.as = "another_actor";
				fixture.ctx.organizationId = ITEM;
				fixture.ctx.client.callTool = (() => {
					throw new Error("mutated carrier");
				}) as TedixHomeClient["callTool"];
			}
			return invoke(name, args, options as never);
		}) as TedixHomeClient["callTool"];
		expect((await capture(`accept ${ITEM}`, fixture.ctx)).code).toBe(0);
		expect(fixture.sources[0]).toContain("Original result");
		expect(fixture.sources[0]).not.toContain("Changed");
		const deadlines = fixture.nativeCalls.map(
			(c) => (c.options as { deadlineAt: number }).deadlineAt,
		);
		expect(new Set(deadlines).size).toBe(1);
	});
	test("does not replay a read-shaped mutation on ambiguous connection loss", async () => {
		const fixture = modernContext({ input: "{}" });
		let calls = 0;
		const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
		fixture.ctx.client.callTool = (async (
			name: string,
			args: Record<string, unknown>,
			options: unknown,
		) => {
			if (name === "configured_work__plan_work_execution_clusters") {
				calls++;
				throw new Error("connection closed after execution");
			}
			return invoke(name, args, options as never);
		}) as TedixHomeClient["callTool"];
		expect((await capture("clusters", fixture.ctx)).code).toBe(WORK_EXIT_FAIL);
		expect(calls).toBe(1);
		await fixture.client.close();
	});
	test("rejects namespace selectors for comment observation mutations", async () => {
		const fixture = makeContext({
			as: "research-lead",
			evidence: "artifact://reproduction",
		});
		await expect(
			runWork(`comment ${ITEM} Observed result`, fixture.ctx),
		).rejects.toThrow("read-only");
		expect(fixture.nativeCalls).toEqual([]);
	});
});

describe("native dispatcher coverage", () => {
	test("covers every current dispatcher key through modern native transport or its local-only path", async () => {
		const direct: Record<
			string,
			{ args?: string; work?: WorkOptions; expected?: number }
		> = {
			checkpoint: { args: "" },
			priority: { args: `${ITEM} urgent` },
			edit: { args: ITEM, work: { doneWhen: "The new outcome" } },
			"agent-turn-triage": {
				args: "",
				work: { input: JSON.stringify({ text: "Fictional turn" }) },
			},
			"choose-tool": {
				args: "",
				work: {
					input: JSON.stringify({
						title: "Fictional task",
						tools: [
							{ executor: "codex", strengths: "large changes" },
							{ executor: "opencode", strengths: "small edits" },
						],
					}),
				},
			},
			"agent-reply-label": {
				args: "",
				work: {
					input: JSON.stringify({
						turnText: "Fictional turn",
						replyText: "yes",
					}),
				},
			},
			"agent-reply-draft-request": {
				args: "",
				work: { input: JSON.stringify({ requestId: ITEM }) },
			},
			"agent-session-report": {
				args: "",
				work: {
					input: JSON.stringify({
						harness: "codex",
						sessionKey: "fixture",
						state: "working",
					}),
				},
			},
			"claim-files": {
				work: { repoKey: "example", paths: ["src/example.ts"] },
			},
			"runner-rules-skill": {
				args: "",
				work: { input: '{"slug":"example"}' },
			},
			list: { args: "" },
			find: { args: "Example" },
			create: { args: "Example result", work: { objective: ITEM } },
			accept: { work: { doneWhen: "Example result" } },
			readiness: {},
			rules: { work: { paths: ["docs/plan.md"], tools: ["send_email"] } },
			start: {},
			run: { work: { command: [process.execPath, "-e", "process.exit(0)"] } },
			handoff: { work: { host: "codex" } },
			comment: { args: `${ITEM} An observed result` },
			"not-before": { args: `${ITEM} 2026-12-01` },
			parent: { args: `${ITEM} none` },
			unrelate: { args: `${ITEM} ${ATTEMPT}`, work: { kind: "blocks" } },
			"authorize-release": {
				work: {
					input: JSON.stringify({
						commitSha: "a".repeat(40),
						version: "1.0.1",
						ref: "refs/heads/main",
					}),
				},
			},
			"authorize-blog": {
				work: {
					campaign: "example",
					contentIds: ITEM,
					validUntil: "2026-10-09T12:00:00Z",
				},
			},
			"revoke-blog": {
				work: { campaign: "example", reason: "Example revocation" },
			},
			heartbeat: {},
			settle: { work: { outcome: "succeeded" } },
			"decide-review": {
				args: `${ITEM} close`,
				work: { reason: "Fictional reason" },
			},
			"submit-evidence": {
				work: {
					claimKey: "example",
					evidenceKind: "test_report",
					evidence: "artifact://example",
				},
			},
			complete: {},
			cancel: {},
			move: { work: { project: "70000000-0000-4000-8000-000000000002" } },
			delegate: { args: "", work: { done: ITEM, note: "Example outcome" } },
			context: {},
			evidence: {},
			attempts: {},
			events: {},
			trailers: {},
		};
		const pathVerbs = new Set([
			"authorize-release",
			"get",
			"epic-get",
			"epic-stage",
			"epic-close",
			"epic-attach",
			"approval-decide",
			"interaction-get",
			"interaction-respond",
			"interaction-cancel",
			"interaction-draft-delivered",
			"admission-get",
			"admission-replace",
			"attempt-grant",
		]);
		const covered: string[] = [];
		for (const verb of workVerbNames()) {
			const spec = direct[verb];
			const fixture = modernContext(
				spec?.work ?? (spec ? {} : { input: "{}" }),
				(source) => {
					if (source.includes("triage_agent_turn"))
						return {
							status: "ok",
							urgency: "later",
							labels: {},
							urgentLabels: [],
							model: "fixture",
							policyVersion: 1,
							latencyMs: 1,
						};
					if (source.includes("label_agent_reply"))
						return { status: "ok", label: "approve", p: 0.9, model: "fixture" };
					if (source.includes("request_agent_reply_draft"))
						return { status: "queued" };
					if (source.includes("get_skills_for_mcp"))
						return { entry: null, usedBy: [] };
					if (source.includes("get_work_admission_specification"))
						return {
							workItemId: ITEM,
							workItemVersion: 1,
							admissionSpecRevision: "fixture-revision",
							resources: [
								{ resourceKey: "file:example:src/example.ts", quantity: 1 },
							],
							budget: null,
						};
					if (source.includes("list_work_resource_pools"))
						return {
							data: [
								{
									pool: {
										id: ITEM,
										orgId: TEST_ORG,
										resourceKey: "file:example:src/example.ts",
										allocationMode: "exclusive",
										capacity: 1,
										ownerRef: null,
										createdAt: "2026-10-07T12:00:00Z",
										updatedAt: null,
										version: 1,
									},
									activeReserved: 0,
									effectiveAvailable: 1,
								},
							],
							nextCursor: null,
						};
					if (source.includes("get_work_item_checkpoint"))
						return {
							id: ITEM,
							projectId: ATTEMPT,
							orgId: TEST_ORG,
							disposition: "accepted",
						};
					if (source.includes("list_work_interaction_cli_rows"))
						return {
							data: [],
							nextCursor: null,
							hasMore: false,
							observedAt: "2026-10-07T12:00:00Z",
						};
					if (source.includes("get_work_items_by_id"))
						return {
							workItem: {
								id: ITEM,
								disposition: "accepted",
								title: "Example",
								...(verb === "delegate"
									? {
											metadata: {
												delegation: {
													leadSession:
														"codex:33333333-3333-4333-8333-333333333333",
													via: "session",
												},
											},
										}
									: {}),
							},
						};
					if (source.includes("start_work_item_attempt"))
						return {
							attempt: {
								id: ATTEMPT,
								expiresAt: new Date(Date.now() + 60_000).toISOString(),
								externalSessionKey:
									"codex:33333333-3333-4333-8333-333333333333",
							},
						};
					if (source.includes("list_work_event_cli_rows"))
						return { events: [], nextSequence: null };
					if (source.includes("match_work_rules"))
						return { workItemId: ITEM, checked: 0, rules: [] };
					if (/list_work_(attempt|evidence)_cli_rows/.test(source))
						return { data: [], nextCursor: null };
					return { id: ITEM };
				},
			);
			if (verb === "checkpoint")
				fixture.ctx.resolveContext = () => ({
					status: "bound",
					workspace: "test",
					mcpUrl: fixture.ctx.mcpUrl!,
					projectId: ATTEMPT,
					workItemId: ITEM,
					contextSessionId: ITEM,
					contextSource: "chat",
				});
			const tail = spec ? (spec.args ?? ITEM) : pathVerbs.has(verb) ? ITEM : "";
			const started = performance.now();
			const result = await capture(`${verb} ${tail}`, fixture.ctx);
			const elapsed = performance.now() - started;
			if (elapsed >= 250)
				console.error(`[timing] work ${verb}: ${elapsed.toFixed(0)}ms`);
			expect({ verb, code: result.code }).toEqual({
				verb,
				code: spec?.expected ?? 0,
			});
			if (verb === "trailers") expect(fixture.wire).toEqual([]);
			else {
				expect(
					fixture.wire.filter((r) => r.name).length,
				).toBeGreaterThanOrEqual(4);
				expect(
					fixture.wire
						.filter((r) => r.name)
						.every(
							(r) =>
								r.name === "get_info" ||
								r.name === "catalog_search" ||
								r.name === "catalog_describe" ||
								r.name!.startsWith("configured_"),
						),
				).toBe(true);
				expect(fixture.wire.some((r) => r.name === "code")).toBe(false);
			}
			covered.push(verb);
			await fixture.client.close();
		}
		expect(covered).toEqual(workVerbNames());
	});
});

describe("native Work publication boundary", () => {
	test("explicitly fetches the output schema and validates Work results against it", async () => {
		for (const valid of [true, false]) {
			const fixture = makeContext(
				{ doneWhen: "Example result" },
				undefined,
				() => ({ id: valid ? ITEM : 123 }),
			);
			const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
			fixture.ctx.client.callTool = (async (name, args, options) => {
				const result = await invoke(name, args, options);
				if (name === "catalog_search") {
					expect(args).toMatchObject({ includeOutputSchema: true });
					(
						result as { results: Array<Record<string, unknown>> }
					).results[0]!.outputSchema = {
						type: "object",
						properties: { id: { type: "string" } },
						required: ["id"],
					};
				}
				if (name === "catalog_describe")
					delete (result as Record<string, unknown>).outputSchema;
				return result;
			}) as TedixHomeClient["callTool"];
			const result = await capture(`accept ${ITEM}`, fixture.ctx);
			expect(result.code).toBe(valid ? 0 : WORK_EXIT_FAIL);
			expect(fixture.sources).toHaveLength(1);
			if (!valid) expect(result.out.join(" ")).not.toContain('"id":123');
		}
	});

	test("refuses an output after caller cancellation even when an injected client ignores abort", async () => {
		const fixture = makeContext({ doneWhen: "Example result" });
		const controller = new AbortController();
		fixture.ctx.signal = controller.signal;
		const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
		fixture.ctx.client.callTool = (async (
			name: string,
			args: Record<string, unknown>,
			options: unknown,
		) => {
			const value = await invoke(name, args, options as never);
			if (name.startsWith("configured_"))
				controller.abort(new Error("Caller stopped"));
			return value;
		}) as TedixHomeClient["callTool"];
		const result = await capture(`accept ${ITEM}`, fixture.ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!).error.message).toContain(
			"Caller stopped",
		);
		expect(fixture.sources).toHaveLength(1);
	});
});

describe("native agent hook factory operations", () => {
	const cases = [
		[
			"agent-turn-triage",
			"triage_agent_turn",
			{ text: "Fictional turn" },
			{
				status: "ok",
				urgency: "later",
				labels: {},
				urgentLabels: [],
				model: "fixture",
				policyVersion: 1,
				latencyMs: 1,
			},
		],
		[
			"agent-reply-label",
			"label_agent_reply",
			{ turnText: "Fictional turn", replyText: "yes" },
			{ status: "ok", label: "approve", p: 0.9, model: "fixture" },
		],
		[
			"agent-reply-draft-request",
			"request_agent_reply_draft",
			{ requestId: ITEM },
			{ status: "queued" },
		],
	] as const;
	test("calls literal configured agent descriptors once with current schemas and no code executor", async () => {
		for (const [verb, tool, input, output] of cases) {
			const { ctx, sources, nativeCalls } = modernContext(
				{ input: JSON.stringify(input) },
				() => output,
			);
			const result = await capture(verb, ctx);
			expect(result.code).toBe(0);
			expect(JSON.parse(result.out[0]!)).toEqual(output);
			expect(sources).toHaveLength(1);
			expect(sources[0]).toContain(`agent.${tool}`);
			expect(
				nativeCalls.filter((x) => x.name === `configured_agent__${tool}`),
			).toHaveLength(1);
			expect(nativeCalls.some((x) => x.name === "code")).toBe(false);
		}
	});
	test("refuses invalid owning input before bootstrap and invalid output without publishing", async () => {
		for (const [verb] of cases) {
			const bad = modernContext({ input: "{}" });
			const inputResult = await capture(verb, bad.ctx);
			expect(inputResult.code).not.toBe(0);
			expect(bad.nativeCalls).toHaveLength(0);
			const [, , input] = cases.find((x) => x[0] === verb)!;
			const badOutput = modernContext({ input: JSON.stringify(input) }, () => ({
				status: "invented",
				addedByServer: true,
			}));
			const outputResult = await capture(verb, badOutput.ctx);
			expect(outputResult.code).not.toBe(0);
			expect([...outputResult.out, ...outputResult.err].join(" ")).toContain(
				"response is not what this CLI expects: status: ",
			);
			expect(outputResult.out.join(" ")).not.toContain('"status":"invented"');
			expect(badOutput.sources).toHaveLength(1);
		}
	});
	test("refuses ineligible or unauthorized configured routes before each purpose call", async () => {
		for (const [verb, , input, output] of cases)
			for (const field of ["eligible", "authorized"]) {
				const fixture = modernContext(
					{ input: JSON.stringify(input) },
					() => output,
				);
				const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
				fixture.ctx.client.callTool = (async (name, args, options) => {
					const result = (await invoke(name, args, options)) as any;
					if (name === "catalog_search")
						result.results[0].native[field] = false;
					return result;
				}) as TedixHomeClient["callTool"];
				expect((await capture(verb, fixture.ctx)).code).not.toBe(0);
				expect(fixture.sources).toEqual([]);
				expect(fixture.wire.some((x) => x.name === "code")).toBe(false);
				await fixture.client.close();
			}
	});

	test("ambiguous draft mutation failure never repeats or falls back", async () => {
		const { ctx, sources, nativeCalls } = modernContext(
			{ input: JSON.stringify({ requestId: ITEM }) },
			() => {
				throw new Error("Connection dropped after dispatch");
			},
		);
		const result = await capture("agent-reply-draft-request", ctx);
		expect(result.code).not.toBe(0);
		expect(sources).toHaveLength(1);
		expect(
			nativeCalls.filter(
				(x) => x.name === "configured_agent__request_agent_reply_draft",
			),
		).toHaveLength(1);
		expect(nativeCalls.some((x) => x.name === "code")).toBe(false);
	});
});

describe("delegation ledger", () => {
	const LEAD = "33333333-3333-4333-8333-333333333333";
	let dir: string;
	let previous: string | undefined;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "tedix-delegate-"));
		previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = dir;
	});
	afterAll(() => {
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	});

	test("creates, accepts and briefs one item, then indexes it for the lead session", async () => {
		const { ctx, sources } = makeContext(
			{ via: "subagent", to: "docs-pass", doneWhen: "Docs build passes" },
			undefined,
			(source) =>
				source.includes("list_work_item_cli_rows")
					? { data: [] }
					: source.includes("create_work_items")
						? { id: ITEM, disposition: "proposed" }
						: { id: ITEM },
		);
		const result = await capture("delegate Rewrite the CLI docs", ctx);
		expect(result.code).toBe(0);
		expect(sources[0]).toContain('"titleContains":"Rewrite the CLI docs"');
		expect(sources[1]).toContain("work.create_work_items");
		expect(sources[1]).toContain('"workClass":"maintenance"');
		expect(sources[1]).toContain(`"leadSession":"codex:${LEAD}"`);
		expect(sources[2]).toContain("work.accept_work_item");
		expect(sources[2]).toContain('"doneLooksLike":"Docs build passes"');
		expect(sources[3]).toContain("work.add_comment");
		expect(sources[3]).toContain("Delegation brief (via subagent → docs-pass");
		expect(readDelegations(process.env, LEAD)).toMatchObject([
			{
				id: ITEM,
				title: "Rewrite the CLI docs",
				via: "subagent",
				to: "docs-pass",
			},
		]);
	});

	test("does not reuse another lead session's same-title delegation", async () => {
		const { ctx, sources } = makeContext(
			{ via: "session", doneWhen: "Shipped" },
			undefined,
			(source) =>
				source.includes("list_work_item_cli_rows")
					? {
							data: [
								{
									id: ITEM,
									title: "Rewrite the CLI docs",
									disposition: "accepted",
								},
							],
						}
					: source.includes("get_work_items_by_id")
						? {
								workItem: {
									id: ITEM,
									title: "Rewrite the CLI docs",
									disposition: "accepted",
									projectId: null,
									parentWorkItemId: null,
									metadata: {
										delegation: {
											via: "session",
											leadSession: "codex:44444444-4444-4444-8444-444444444444",
										},
									},
								},
							}
						: { id: ATTEMPT, disposition: "proposed" },
		);
		const result = await capture("delegate Rewrite the CLI docs", ctx);
		expect(result.code).toBe(0);
		expect(sources.some((s) => s.includes("create_work_items"))).toBe(true);
		expect(
			sources
				.filter((s) =>
					/work\.(add_comment|accept_work_item|complete_work_item)/.test(s),
				)
				.every((s) => !s.includes(ITEM)),
		).toBe(true);
		expect(result.out.join("\n")).toContain('"reused":false');
	});

	test.each([
		["same session", {}, {}, true],
		[
			"different destination",
			{},
			{
				metadata: {
					delegation: {
						leadSession: `codex:${LEAD}`,
						via: "session",
						to: "other",
					},
				},
			},
			false,
		],
		[
			"different via",
			{},
			{
				metadata: {
					delegation: { leadSession: `codex:${LEAD}`, via: "subagent" },
				},
			},
			false,
		],
		["missing metadata", {}, { metadata: null }, false],
		["different project", {}, { projectId: ATTEMPT }, false],
		["parented versus root", {}, { parentWorkItemId: ATTEMPT }, false],
		["same parent", { parent: ATTEMPT }, { parentWorkItemId: ATTEMPT }, true],
		[
			"different parent",
			{ parent: ATTEMPT },
			{ parentWorkItemId: LEAD },
			false,
		],
		["root versus parented", { parent: ATTEMPT }, {}, false],
		["terminal detail", {}, { disposition: "completed" }, false],
		["renamed detail", {}, { title: "Other work" }, false],
	] as const)(
		"scopes same-title reuse: %s",
		async (_name, options, changes, reused) => {
			const item = {
				id: ITEM,
				title: "rewrite the cli docs",
				disposition: "accepted",
				projectId: null,
				parentWorkItemId: null,
				metadata: {
					delegation: { via: "session", leadSession: `codex:${LEAD}` },
				},
				...changes,
			};
			const { ctx, sources } = makeContext(
				{ via: "session", doneWhen: "Shipped", ...options },
				undefined,
				(source) =>
					source.includes("list_work_item_cli_rows")
						? {
								data: [
									{
										id: ITEM,
										title: "rewrite the cli docs",
										disposition: "accepted",
									},
								],
							}
						: source.includes("get_work_items_by_id")
							? {
									workItem: source.includes(ATTEMPT)
										? { id: ATTEMPT, projectId: null }
										: item,
								}
							: { id: LEAD, disposition: "proposed" },
			);
			const result = await capture("delegate Rewrite the CLI docs", ctx);
			expect(result.code).toBe(0);
			expect(sources.some((s) => s.includes("create_work_items"))).toBe(
				!reused,
			);
			expect(result.out.join("\n")).toContain(`"reused":${reused}`);
			const writes = sources.filter((s) =>
				/work\.(add_comment|accept_work_item|complete_work_item)/.test(s),
			);
			expect(writes.every((s) => s.includes(reused ? ITEM : LEAD))).toBe(true);
		},
	);

	test("--done records the outcome, completes the owned item and forgets it locally", async () => {
		const remaining = readDelegations(process.env, LEAD).filter(
			(row) => row.id !== ITEM,
		);
		const { ctx, sources } = makeContext(
			{ done: ITEM, note: "Docs merged" },
			undefined,
			() => ({
				workItem: {
					id: ITEM,
					metadata: { delegation: { leadSession: `codex:${LEAD}` } },
				},
			}),
		);
		expect((await capture("delegate", ctx)).code).toBe(0);
		expect(sources[0]).toContain("get_work_items_by_id");
		expect(sources[1]).toContain("Delegation settled: Docs merged");
		expect(sources[2]).toContain("work.complete_work_item");
		expect(readDelegations(process.env, LEAD)).toEqual(remaining);
	});

	test("--done refuses unrelated Work without writes", async () => {
		const { ctx, sources } = makeContext(
			{ done: ITEM, note: "Docs merged" },
			undefined,
			() => ({
				workItem: {
					id: ITEM,
					metadata: { delegation: { leadSession: "codex:other" } },
				},
			}),
		);
		await expect(runWork("delegate", ctx)).rejects.toThrow(
			"originating lead session",
		);
		expect(sources).toHaveLength(1);
	});

	test.each(["create", "delegate"])(
		"%s forwards --parent and a complete task contract and inherits its project",
		async (verb) => {
			const { ctx, sources } = makeContext(
				{
					parent: ATTEMPT,
					via: "session",
					doneWhen: "Shipped",
					taskContract: JSON.stringify(CLI_TASK_CONTRACT),
				},
				undefined,
				(source) =>
					source.includes("get_work_items_by_id")
						? { workItem: { id: ATTEMPT, projectId: LEAD } }
						: source.includes("list_work_item_cli_rows")
							? { data: [] }
							: { id: ITEM, disposition: "proposed" },
			);
			expect((await capture(`${verb} Child`, ctx)).code).toBe(0);
			const create = sources.find((s) => s.includes("create_work_items"));
			expect(create).toContain(`"parentWorkItemId":"${ATTEMPT}"`);
			expect(create).toContain(
				`"taskContract":${JSON.stringify(CLI_TASK_CONTRACT)}`,
			);
			expect(create).toContain(`"projectId":"${LEAD}"`);
			expect(create).not.toContain('"workClass":"maintenance"');
		},
	);

	test.each(["create", "delegate"])(
		"%s rejects invalid, missing, denied and conflicting parents before writes",
		async (verb) => {
			for (const scenario of [
				"invalid",
				"missing",
				"denied",
				"project",
				"malformed",
			] as const) {
				const { ctx, sources } = makeContext(
					{
						parent: scenario === "invalid" ? "bad-id" : ATTEMPT,
						...(scenario === "project" ? { project: ITEM } : {}),
						via: "session",
						doneWhen: "Shipped",
					},
					undefined,
					() =>
						scenario === "missing" || scenario === "denied"
							? {
									code: scenario === "missing" ? "NOT_FOUND" : "FORBIDDEN",
									message: scenario,
									defined: true,
								}
							: {
									workItem: {
										id: scenario === "malformed" ? ITEM : ATTEMPT,
										projectId: LEAD,
									},
								},
				);
				await expect(runWork(`${verb} Child`, ctx)).rejects.toThrow(/parent/);
				expect(sources.every((s) => s.includes("get_work_items_by_id"))).toBe(
					true,
				);
			}
		},
	);

	test("detail-read failure stops reuse before any mutation", async () => {
		const { ctx, sources } = makeContext(
			{ via: "session", doneWhen: "Shipped" },
			undefined,
			(source) =>
				source.includes("list_work_item_cli_rows")
					? { data: [{ id: ITEM, title: "Child", disposition: "accepted" }] }
					: { code: "FORBIDDEN", message: "denied", defined: true },
		);
		expect((await capture("delegate Child", ctx)).code).not.toBe(0);
		expect(sources).toHaveLength(2);
	});

	test("refuses a delegation without --via, --done-when or a settlement note", async () => {
		await expect(
			runWork("delegate Thing", makeContext({ doneWhen: "x" }).ctx),
		).rejects.toThrow(/--via subagent\|session/);
		await expect(
			runWork("delegate Thing", makeContext({ via: "subagent" }).ctx),
		).rejects.toThrow(/--done-when/);
		await expect(
			runWork("delegate", makeContext({ done: ITEM }).ctx),
		).rejects.toThrow(/--note/);
	});
});

describe("exact-chat Work handoff registration", () => {
	test("preview writes nothing and repeated registration preserves its receipt", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-work-launch-"));
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = dir;
		const target = "codex:88888888-8888-4888-8888-888888888888";
		try {
			const { ctx } = makeContext(
				{ host: "codex", to: target },
				undefined,
				() => ({
					workItem: {
						id: ITEM,
						title: "Fixture Work",
						disposition: "accepted",
						projectId: ATTEMPT,
						orgId: TEST_ORG,
					},
				}),
			);
			ctx.mcpUrl = "https://fixture.example.invalid/mcp";
			ctx.organizationId = TEST_ORG;
			const binding = {
				status: "bound" as const,
				contextSource: "chat" as const,
				contextSessionId: target.slice(6),
				workspace: "test",
				mcpUrl: ctx.mcpUrl,
				projectId: ATTEMPT,
				organization: TEST_ORG,
			};
			ctx.resolveContext = () => binding;
			for (const mismatch of [
				{ contextSource: "default" as const },
				{ workspace: "other" },
				{ organization: "other" },
				{ projectId: ITEM },
				{ mcpUrl: "https://other.example.invalid/mcp" },
			]) {
				ctx.resolveContext = () => ({ ...binding, ...mismatch });
				await expect(runWork(`handoff ${ITEM}`, ctx)).rejects.toThrow(
					"explicitly bound",
				);
				expect(readDelegations(process.env, target)).toHaveLength(0);
			}
			ctx.resolveContext = () => binding;
			expect((await capture(`handoff ${ITEM}`, ctx)).code).toBe(0);
			expect(readDelegations(process.env, target)).toHaveLength(0);
			ctx.work.launch = true;
			expect((await capture(`handoff ${ITEM}`, ctx)).code).toBe(0);
			expect(
				JSON.parse(
					readFileSync(
						join(dir, "decision-capture", `${target.slice(6)}.session.json`),
						"utf8",
					),
				),
			).toEqual({ host: "codex", cwd: process.cwd() });
			const { recordDelegation } = await import("./delegation-ledger");
			const entry = readDelegations(process.env, target)[0]!;
			recordDelegation(process.env, target, {
				...entry,
				deliveredAt: "2026-10-11T20:00:00Z",
			});
			expect((await capture(`handoff ${ITEM}`, ctx)).code).toBe(0);
			expect(readDelegations(process.env, target)[0]?.deliveredAt).toBe(
				"2026-10-11T20:00:00Z",
			);
			ctx.work.to = "another-chat";
			await expect(runWork(`handoff ${ITEM}`, ctx)).rejects.toThrow(
				/exact codex/,
			);
		} finally {
			if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("resolveAgentSession", () => {
	// The ancestry case supplies its own process tree; other fixtures have no host.
	beforeEach(() => setProcessTableReader(() => []));
	afterEach(() => setProcessTableReader());

	const keys = [
		"TEDIX_AGENT_SESSION",
		"CLAUDE_CODE_SESSION_ID",
		"CLAUDECODE",
		"CODEX_SESSION_ID",
		"CODEX_THREAD_ID",
		"CURSOR_TRACE_ID",
	] as const;

	test.each([
		["CLAUDE_CODE_SESSION_ID", "claude-code"],
		["CODEX_SESSION_ID", "codex"],
		["CODEX_THREAD_ID", "codex"],
		["CURSOR_TRACE_ID", "cursor"],
	])("preserves a single %s identity", (key, harness) => {
		const saved = keys.map((name) => [name, process.env[name]] as const);
		try {
			for (const name of keys) delete process.env[name];
			process.env[key] = "only-session";
			expect(resolveAgentSession()).toEqual({
				session: `${harness}:only-session`,
				harness,
				derived: false,
			});
		} finally {
			for (const [name, value] of saved)
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
		}
	});

	test.each([
		["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"],
		["CODEX_SESSION_ID", "CLAUDE_CODE_SESSION_ID"],
		["CLAUDE_CODE_SESSION_ID", "CURSOR_TRACE_ID"],
		["CODEX_THREAD_ID", "CURSOR_TRACE_ID"],
	])(
		"refuses writes with %s and %s while preserving reads and overrides",
		async (parent, child) => {
			const saved = keys.map((key) => [key, process.env[key]] as const);
			try {
				for (const key of keys) delete process.env[key];
				process.env[parent] = "parent-session";
				process.env[child] = "child-session";
				const ambiguous = resolveAgentSession();
				expect(ambiguous).toMatchObject({ harness: "cli", derived: true });
				expect(ambiguous?.ambiguousNative).toHaveLength(2);
				const { ctx, sources } = makeContext({
					session: undefined,
					project: ITEM,
				});
				await expect(runWork('create "Ambiguous write"', ctx)).rejects.toThrow(
					/Ambiguous.*parent-session.*child-session|Ambiguous.*child-session.*parent-session/,
				);
				expect(sources).toHaveLength(0);
				expect(await runWork("list", ctx)).toBe(0);
				process.env.TEDIX_AGENT_SESSION = "codex:chosen-env";
				expect(resolveAgentSession()).toEqual({
					session: "codex:chosen-env",
					harness: "codex",
					derived: false,
				});
				expect(resolveAgentSession("cursor:chosen-flag")).toEqual({
					session: "cursor:chosen-flag",
					harness: "cursor",
					derived: false,
				});
			} finally {
				for (const [key, value] of saved)
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
			}
		},
	);

	test("the nearer host in the process tree owns inherited session ids", () => {
		const saved = [...keys, "CLAUDE_PID"].map(
			(key) => [key, process.env[key]] as const,
		);
		try {
			for (const key of keys) delete process.env[key];
			process.env.CLAUDE_CODE_SESSION_ID = "launcher-claude";
			process.env.CLAUDE_PID = "900";
			process.env.CODEX_THREAD_ID = "own-codex";
			setProcessTableReader(() => [
				{ pid: process.pid, ppid: 801, command: "tedix" },
				{ pid: 801, ppid: 802, command: "/bin/zsh" },
				{ pid: 802, ppid: 900, command: "/usr/local/bin/codex" },
				{ pid: 900, ppid: 1, command: "/opt/claude/versions/2.1.306" },
			]);
			expect(resolveAgentSession()).toEqual({
				session: "codex:own-codex",
				harness: "codex",
				derived: false,
			});
			setProcessTableReader(() => [
				{ pid: process.pid, ppid: 900, command: "tedix" },
				{ pid: 900, ppid: 802, command: "/opt/claude/versions/2.1.306" },
				{ pid: 802, ppid: 1, command: "/usr/local/bin/codex" },
			]);
			expect(resolveAgentSession()?.session).toBe(
				"claude-code:launcher-claude",
			);
			// No harness ancestor: still ambiguous, writes still refuse.
			setProcessTableReader(() => [
				{ pid: process.pid, ppid: 1, command: "tedix" },
			]);
			expect(resolveAgentSession()?.ambiguousNative).toHaveLength(2);
		} finally {
			setProcessTableReader(() => []);
			for (const [key, value] of saved)
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
		}
	});

	test("labels a Codex thread codex even inside a Claude Code shell", () => {
		const saved = keys.map((key) => [key, process.env[key]] as const);
		try {
			for (const key of keys) delete process.env[key];
			process.env.CLAUDECODE = "1";
			process.env.CODEX_THREAD_ID = "00000000-0000-4000-8000-0000000000a3";
			expect(resolveAgentSession()).toEqual({
				session: "codex:00000000-0000-4000-8000-0000000000a3",
				harness: "codex",
				derived: false,
			});
			process.env.CLAUDE_CODE_SESSION_ID = "c1";
			expect(resolveAgentSession()?.ambiguousNative).toEqual([
				"claude-code:c1",
				"codex:00000000-0000-4000-8000-0000000000a3",
			]);
		} finally {
			for (const [key, value] of saved)
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
		}
	});
});

describe("terminal Work worktree cleanup", () => {
	for (const verb of ["settle", "complete", "cancel"]) {
		test(`${verb} cleans up only after board success`, async () => {
			let succeed = false;
			const { ctx } = makeContext({ outcome: "succeeded" }, ATTEMPT, () =>
				succeed
					? { id: ITEM }
					: { code: "CONFLICT", status: 409, message: "refused" },
			);
			const requests: unknown[] = [];
			ctx.cleanupWorktrees = (request) => {
				requests.push(request);
				return [{ path: "/tmp/owned", removed: true }];
			};
			expect((await capture(`${verb} ${ITEM}`, ctx)).code).toBe(WORK_EXIT_FAIL);
			expect(requests).toHaveLength(0);
			succeed = true;
			expect((await capture(`${verb} ${ITEM}`, ctx)).code).toBe(0);
			expect(requests).toEqual([
				{
					workItemId: ITEM,
					agentSession: ctx.work.session,
					...(verb === "settle" ? { attemptId: ATTEMPT } : {}),
				},
			]);
		});
	}
	test("cleanup failure does not misreport a successful settlement as a failed remote write", async () => {
		const { ctx, attemptStore } = makeContext(
			{ outcome: "succeeded" },
			ATTEMPT,
		);
		ctx.cleanupWorktrees = () => {
			throw new Error("offline");
		};
		const result = await capture(`settle ${ITEM}`, ctx);
		expect(result.code).toBe(0);
		expect(result.out.join("\n")).toContain("offline");
		expect(
			attemptStore.get({
				workspace: "test",
				actor: "credential",
				agentSession: ctx.work.session!,
				workItemId: ITEM,
			}),
		).toBeNull();
	});
});

test("registers a lane on its admitted Attempt and rejects the flag on other verbs", async () => {
	const { ctx, sources } = makeContext({ lane: true });
	expect((await capture(`start ${ITEM}`, ctx)).code).toBe(0);
	expect(sources.some((source) => source.includes('"lane":true'))).toBe(true);
	await expect(runWork(`heartbeat ${ITEM}`, ctx)).rejects.toThrow(
		"only valid with work start",
	);
});

describe("comment text options", () => {
	test("sends explicit observation evidence and stance, leaving ordinary notes uncredited", async () => {
		for (const work of [
			{},
			{ evidence: "artifact://result", contradicts: true },
		]) {
			const { ctx, sources } = makeContext(work);
			expect((await capture(`comment ${ITEM} Observed result`, ctx)).code).toBe(
				0,
			);
			if (work.evidence)
				expect(sources[0]).toContain(
					'"observation":{"evidenceRef":"artifact://result","stance":"contradicts"}',
				);
			else expect(sources[0]).not.toContain('"observation"');
		}
		const { ctx, sources } = makeContext({ contradicts: true });
		await expect(
			capture(`comment ${ITEM} Observed result`, ctx),
		).rejects.toThrow("requires --evidence");
		expect(sources).toEqual([]);
	});

	test.each(["--body", "--message", "--text"])(
		"posts the trimmed %s value",
		async (flag) => {
			const { options } = parseOptions([
				"work",
				"comment",
				ITEM,
				"positional",
				flag,
				" flag body ",
			]);
			const { ctx, sources } = makeContext();
			expect((await capture(options.prompt!, ctx)).code).toBe(0);
			expect(sources).toHaveLength(1);
			expect(sources[0]).toContain('"body":"flag body"');
		},
	);

	test.each([[], ["--body", " "], ["--message= "], ["--text", ""]])(
		"rejects empty text before a native call: %j",
		async (...flags: string[]) => {
			const { options } = parseOptions(["work", "comment", ITEM, ...flags]);
			const { ctx, sources } = makeContext();
			await expect(capture(options.prompt!, ctx)).rejects.toThrow(
				"work comment requires a work item id and comment text",
			);
			expect(sources).toHaveLength(0);
		},
	);
});

describe("claim discovery retry budget", () => {
	test("retries a native discovery deadline before sending admission once", async () => {
		const fixture = makeContext();
		const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
		let discovery = 0;
		fixture.ctx.client.callTool = async (name, args, options) => {
			if (name === "get_info" && ++discovery === 1)
				throw new Error("Native call deadline elapsed");
			return invoke(name, args, options);
		};
		const result = await capture(`start ${ITEM}`, fixture.ctx);
		expect(result.code).toBe(0);
		expect(discovery).toBe(2);
		expect(
			fixture.sources.filter((source) =>
				source.includes("start_work_item_attempt"),
			),
		).toHaveLength(1);
		const logs = result.err.map((line) => JSON.parse(line));
		expect(logs.filter((row) => row.event === "read-retry")).toHaveLength(1);
		expect(new Set(logs.map((row) => row.budgetId)).size).toBe(1);
	});

	test("never resends an admission whose response times out", async () => {
		const fixture = makeContext({}, undefined, () => {
			throw new Error("Native call deadline elapsed");
		});
		expect((await capture(`start ${ITEM}`, fixture.ctx)).code).toBe(
			WORK_EXIT_FAIL,
		);
		expect(
			fixture.sources.filter((source) =>
				source.includes("start_work_item_attempt"),
			),
		).toHaveLength(1);
	});
});

test("claim discovery and mutation retain the parent subprocess deadline", async () => {
	const previous = process.env.TEDIX_CLI_READ_DEADLINE_AT;
	const parent = Date.now() + 5000;
	process.env.TEDIX_CLI_READ_DEADLINE_AT = String(parent);
	try {
		const fixture = makeContext();
		expect((await capture(`start ${ITEM}`, fixture.ctx)).code).toBe(0);
		const deadlines = fixture.nativeCalls.map(
			(call) => (call.options as { deadlineAt: number }).deadlineAt,
		);
		expect(deadlines.every((deadline) => deadline <= parent)).toBe(true);
		expect(deadlines.at(-1)).toBe(parent);
	} finally {
		if (previous === undefined) delete process.env.TEDIX_CLI_READ_DEADLINE_AT;
		else process.env.TEDIX_CLI_READ_DEADLINE_AT = previous;
	}
});

describe("work wait", () => {
	test("makes one read call with defaults and preserves the continuation", async () => {
		const value = {
			reason: "timeout",
			cursor: { workItemId: ITEM, event: 3, message: 2, response: 1 },
			changes: [],
		};
		const { ctx, sources } = makeContext({}, undefined, () => value);
		const result = await capture(`wait ${ITEM}`, ctx);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.out[0]!)).toEqual(value);
		expect(sources).toHaveLength(1);
		expect(sources[0]).toBe(`work.wait_work_items({"id":"${ITEM}"})`);
	});
	test("passes a previous cursor and reports a refused wait as failure", async () => {
		const input = {
			timeoutMs: 5000,
			cursor: { workItemId: ITEM, event: 3, message: 2, response: 1 },
		};
		const { ctx, sources } = makeContext(
			{ input: JSON.stringify(input) },
			undefined,
			() => ({
				defined: true,
				code: "FORBIDDEN",
				status: 403,
				message: "Read access required",
			}),
		);
		const result = await capture(`wait ${ITEM}`, ctx);
		expect(result.code).toBe(2);
		expect(sources).toHaveLength(1);
		expect(sources[0]).toContain('"timeoutMs":5000');
		expect(sources[0]).toContain('"response":1');
	});
});

test("accept forwards task terms from a file, while malformed terms fail before writes", async () => {
	const path = join(testConfigDir, "task-contract.json");
	writeFileSync(path, JSON.stringify(CLI_TASK_CONTRACT));
	const parsed = parseOptions([
		"work",
		"accept",
		ITEM,
		"--done-when",
		"Shipped",
		"--task-contract",
		`@${path}`,
	]);
	expect(parsed.options.workTaskContract).toBe(`@${path}`);
	const valid = makeContext({
		doneWhen: "Shipped",
		taskContract: parsed.options.workTaskContract,
	});
	expect((await capture(`accept ${ITEM}`, valid.ctx)).code).toBe(0);
	expect(valid.sources[0]).toContain(
		`"taskContract":${JSON.stringify(CLI_TASK_CONTRACT)}`,
	);
	const invalid = makeContext({
		doneWhen: "Shipped",
		taskContract: '{"version":2}',
	});
	await expect(runWork(`accept ${ITEM}`, invalid.ctx)).rejects.toThrow(
		"--task-contract requires complete task contract terms",
	);
	expect(invalid.sources).toHaveLength(0);
});

describe("work run command lifecycle", () => {
	function commandFixture(
		script: string,
		response?: (source: string) => unknown,
	) {
		return makeContext(
			{ command: [process.execPath, "-e", script], note: "Command result" },
			undefined,
			(source) => {
				if (source.includes("start_work_item_attempt"))
					return {
						attempt: {
							id: ATTEMPT,
							expiresAt: new Date(Date.now() + 600).toISOString(),
						},
					};
				if (response) return response(source);
				if (source.includes("heartbeat_work_item_attempt"))
					return { expiresAt: new Date(Date.now() + 600).toISOString() };
				return { id: ITEM };
			},
		);
	}

	test("renews across the initial lease and completes only after successful settlement", async () => {
		const fixture = commandFixture("await Bun.sleep(900)");
		const start = Date.now();
		expect((await capture(`run ${ITEM}`, fixture.ctx)).code).toBe(0);
		expect(Date.now() - start).toBeGreaterThan(600);
		const renewals = fixture.sources.filter((source) =>
			source.includes("heartbeat_work_item_attempt"),
		);
		expect(renewals.length).toBeGreaterThanOrEqual(3);
		for (const source of renewals)
			expect(source).toContain(`"attemptId":"${ATTEMPT}"`);
		expect(fixture.sources.at(-2)).toContain('"outcome":"succeeded"');
		expect(fixture.sources.at(-2)).toContain('"summary":"Command result"');
		expect(fixture.sources.at(-1)).toContain("complete_work_item");
	});

	test("settles the Attempt it started when the local cache changes", async () => {
		const fixture = commandFixture("await Bun.sleep(50)");
		const store = fixture.attemptStore;
		const get = store.get;
		let replaced = false;
		fixture.ctx.attemptStore = {
			...store,
			get: (key) => {
				const attemptId = get(key);
				if (!replaced && attemptId === ATTEMPT) {
					replaced = true;
					store.set(key, "replacement");
				}
				return attemptId;
			},
		};
		expect((await capture(`run ${ITEM}`, fixture.ctx)).code).toBe(0);
		const settlement = fixture.sources.find((source) =>
			source.includes("settle_work_item_attempt"),
		);
		expect(settlement).toContain(`"attemptId":"${ATTEMPT}"`);
		expect(
			store.get({
				workspace: "test",
				actor: "credential",
				agentSession: fixture.ctx.work.session!,
				workItemId: ITEM,
			}),
		).toBe("replacement");
	});

	test("settles nonzero and spawn errors as failed without completing Work", async () => {
		for (const command of [
			[process.execPath, "-e", "process.exit(7)"],
			["/no-such-command"],
		]) {
			const fixture = commandFixture("");
			fixture.ctx.work.command = command;
			const result = await capture(`run ${ITEM}`, fixture.ctx);
			expect(result.code).toBe(command.length === 1 ? 1 : 7);
			expect(fixture.sources.at(-1)).toContain('"outcome":"failed"');
			expect(fixture.sources.join(" ")).not.toContain("complete_work_item");
		}
	});

	test("stale renewal kills the command before it can write its result", async () => {
		const directory = mkdtempSync(join(tmpdir(), "work-run-"));
		const marker = join(directory, "finished");
		try {
			const fixture = commandFixture(
				`await Bun.sleep(900); await Bun.write(${JSON.stringify(marker)}, 'done')`,
				() => ({
					defined: true,
					code: "CONFLICT",
					status: 409,
					message: "stale attempt",
				}),
			);
			expect((await capture(`run ${ITEM}`, fixture.ctx)).code).toBe(
				WORK_EXIT_FAIL,
			);
			await Bun.sleep(950);
			expect(() => readFileSync(marker)).toThrow();
			expect(fixture.sources.join(" ")).not.toContain(
				"settle_work_item_attempt",
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("interrupt releases the Attempt as cancelled", async () => {
		const fixture = commandFixture("await Bun.sleep(900)");
		const controller = new AbortController();
		fixture.ctx.signal = controller.signal;
		const timer = setTimeout(() => controller.abort(), 100);
		try {
			expect((await capture(`run ${ITEM}`, fixture.ctx)).code).toBe(130);
			expect(fixture.sources.at(-1)).toContain('"outcome":"cancelled"');
		} finally {
			clearTimeout(timer);
		}
	});
});

describe("bounded Work writes", () => {
	test("accepts a 20k comment, 1000-character routing note and 500-character decision label", async () => {
		const original = "c".repeat(20_000);
		const fixture = makeContext({}, ATTEMPT);
		const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
		fixture.ctx.client.callTool = async (name, args, options) => {
			if (name === "configured_work__add_comment")
				(
					workItemsContract.addComment["~orpc"].inputSchemas![0] as ZodType
				).parse(args);
			if (name === "configured_work__update_work_item_specification")
				(
					workItemsContract.updateSpecification["~orpc"]
						.inputSchemas![0] as ZodType
				).parse(args);
			if (name === "configured_work__submit_work_item_evidence")
				(
					workItemsContract.submitEvidence["~orpc"].inputSchemas![0] as ZodType
				).parse(args);
			if (name === "configured_work__record_agent_decision")
				RecordAgentDecisionInputSchema.parse(args);
			return invoke(name, args, options);
		};
		const previousOrigin = process.env.TEDIX_OS_URL;
		try {
			process.env.TEDIX_OS_URL = "https://desk.example.test";
			expect(
				(await capture(`comment ${ITEM} ${original}`, fixture.ctx)).code,
			).toBe(0);
		} finally {
			if (previousOrigin === undefined) delete process.env.TEDIX_OS_URL;
			else process.env.TEDIX_OS_URL = previousOrigin;
		}
		fixture.ctx.work.input = JSON.stringify({
			executorReference: { type: "external_agent", id: "codex" },
			idleReassignment: {
				fromExecutor: "any-local",
				unavailableSince: "2030-01-01T00:00:00Z",
				reason: "chosen",
				detail: "r".repeat(1000),
			},
		});
		expect((await capture(`edit ${ITEM}`, fixture.ctx)).code).toBe(0);
		await callConfiguredNativeTool(fixture.ctx, "work.record_agent_decision", {
			agentSession: fixture.ctx.work.session,
			decisionClass: "lane.route",
			question: "Which lane?",
			options: [
				{ id: "codex", label: "l".repeat(500) },
				{ id: "claude", label: "Claude" },
			],
			chosen: "codex",
			reason: "Available",
			reversibility: "two_way",
			workItemId: ITEM,
		});
		const calls = fixture.nativeCalls;
		const evidence = calls.find(
			(call) => call.name === "configured_work__submit_work_item_evidence",
		)!;
		expect(evidence.args).toMatchObject({
			id: ITEM,
			attemptId: ATTEMPT,
			metadata: { fields: { body: original } },
			uri: `https://desk.example.test/work/items/${ITEM}?attempt=${ATTEMPT}`,
		});
		const comment = calls.find(
			(call) => call.name === "configured_work__add_comment",
		)!;
		expect(comment.args.body).toContain(
			`Full text: ${evidence.args.uri}#evidence-${ITEM}`,
		);
		expect(comment.args.body).toContain("... (cut, ");
		expect(calls.indexOf(evidence)).toBeLessThan(calls.indexOf(comment));
		const routing = calls.find(
			(call) => call.name === "configured_work__update_work_item_specification",
		)!;
		expect(
			(routing.args.idleReassignment as { detail: string }).detail,
		).toContain("... (cut, ");
		const decision = calls.find(
			(call) => call.name === "configured_work__record_agent_decision",
		)!;
		expect((decision.args.options as { label: string }[])[0]!.label).toContain(
			"... (cut, ",
		);
	});

	test("keeps the original comment unsent when full-text evidence fails", async () => {
		const fixture = makeContext({}, ATTEMPT, (source) =>
			source.includes("submit_work_item_evidence")
				? { ok: false, error: "Evidence unavailable" }
				: { id: ITEM },
		);
		const result = await capture(
			`comment ${ITEM} ${"c".repeat(20_000)}`,
			fixture.ctx,
		);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(result.out.join()).toContain("WORK_WRITE_CLIENT_BUG");
		expect(
			fixture.sources.some((source) => source.startsWith("work.add_comment(")),
		).toBe(false);
	});
});
