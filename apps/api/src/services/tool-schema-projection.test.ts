/**
 * Synthetic golden fixtures cover generated schemas, tool identity, and
 * persisted metadata. Real contract endpoints cover gateway policy overrides.
 */
import { parseToolPolicyMetadata } from "@tedix/api-contract/schemas/tools";
import {
	resolveContractEndpoint,
	type ResolvedContractEndpoint,
} from "@tedix/api-contract/utils/contract-routers";
import type { AppTool } from "@tedix/db/schema";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import {
	annotationsForEndpoint,
	buildProjectedTool,
	changedProjectionColumns,
	generatedToolIdForEndpoint,
	mergeGeneratedConfig,
	projectionContractHash,
	projectionCandidates,
	titleFromToolId,
	sha256,
} from "./tool-schema-projection";
import {
	AGENT_TURN_TRIAGE_TOOL_ID_OVERRIDES,
	LIVENESS_REPORT_ENDPOINTS,
	OS_TOOL_ID_OVERRIDES,
	OS_KIND_OVERRIDES,
	SITE_TOOL_ID_OVERRIDES,
	SKILL_WORKFLOW_KIND_OVERRIDES,
	WORK_HIERARCHY_TOOL_ID_OVERRIDES,
	WORK_HIERARCHY_KIND_OVERRIDES,
} from "./tool-schema-overrides";

it("preserves persisted SHA-256 bytes for sorted keys and UTF-8 values", async () => {
	const value = { z: [null, "Grüße 🌍", true], a: { second: 2, first: 1 } };
	const canonical = '{"a":{"first":1,"second":2},"z":[null,"Grüße 🌍",true]}';
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(canonical),
	);
	const expected = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	expect(await sha256(value)).toBe(expected);
	expect(await sha256({ a: value.a, z: value.z })).toBe(expected);
});

function endpoint(
	overrides: Partial<ResolvedContractEndpoint> & {
		router: string;
		procPath: string;
	},
): ResolvedContractEndpoint {
	const proc = overrides.procPath.split("/").at(-1)!;
	return {
		proc,
		route: undefined,
		inputSchema: z.object({ id: z.string() }),
		outputSchema: undefined,
		...overrides,
	};
}

it("projects fixed-corpus qualification through the normal managed write tool surface", () => {
	for (const options of [
		{},
		{ router: "workAgentSessions" },
		{ endpoints: ["workAgentSessions/evaluateLedgerModel"] },
	]) {
		const projected = projectionCandidates(options).find(
			(row) =>
				row.router === "workAgentSessions" &&
				row.procPath === "evaluateLedgerModel",
		);
		expect(projected).toBeDefined();
		expect(
			mergeGeneratedConfig(undefined, projected!, emptyObjectSchema),
		).toMatchObject({
			transport: "rpc",
			endpoint: "workAgentSessions/evaluateLedgerModel",
			nativeDirect: true,
		});
		expect(
			annotationsForEndpoint(
				projected!,
				WORK_HIERARCHY_KIND_OVERRIDES["workAgentSessions/evaluateLedgerModel"],
			),
		).toMatchObject({ readOnlyHint: false, destructiveHint: false });
	}
	expect(
		WORK_HIERARCHY_TOOL_ID_OVERRIDES["workAgentSessions/evaluateLedgerModel"],
	).toBe("evaluate_ledger_model");
});

const emptyObjectSchema = {
	type: "object",
	properties: {},
} as unknown as AppTool["inputSchema"];

const listSkillsByApp = endpoint({
	router: "skills",
	procPath: "listByApp",
	route: {
		method: "GET",
		path: "/skills/by-app",
		summary: "List skills by app",
		description: "List the skills attached to one app.",
	},
	inputSchema: z.object({
		appId: z.string().uuid(),
		limit: z.number().int().min(1).max(100).optional(),
	}),
	outputSchema: z.object({
		items: z.array(z.object({ id: z.string(), name: z.string() })),
	}),
});

const runDurableCode = endpoint({
	router: "tedis",
	procPath: "runTediDurableCode",
	route: { method: "POST", path: "/tedis/{tediId}/code" },
	inputSchema: z.object({ tediId: z.string(), code: z.string() }),
});

const listMembers = endpoint({
	router: "members",
	procPath: "list",
	route: { method: "GET", path: "/organizations/{organizationId}/members" },
	inputSchema: z.object({ organizationId: z.string().uuid() }),
});

describe("generatedToolIdForEndpoint", () => {
	it.each([
		[endpoint({ router: "apps", procPath: "get" }), "get_apps"],
		[
			endpoint({ router: "skills", procPath: "listByApp" }),
			"list_skills_by_app",
		],
		[
			endpoint({ router: "skills", procPath: "listForMcp" }),
			"list_skills_for_mcp",
		],
		[
			endpoint({ router: "memoryGraph", procPath: "searchMemoryGraph" }),
			"search_memory_graph",
		],
		[
			endpoint({ router: "apiKeys", procPath: "rotateAccessKey" }),
			"rotate_access_key",
		],
		[endpoint({ router: "graph", procPath: "gaps/detect" }), "gaps_detect"],
		[
			endpoint({
				router: "docs",
				procPath: "listSites",
				route: { operationId: "listDocsSites" },
			}),
			"list_docs_sites",
		],
	])("%o → %s", (candidate, expected) => {
		expect(generatedToolIdForEndpoint(candidate)).toBe(expected);
	});
});

it("renames the admin Docs listing in place without changing its RPC target", async () => {
	const candidate = resolveContractEndpoint("docs/listSites")!;
	const original = await buildProjectedTool("app", candidate);
	const existing = {
		...original.tool,
		id: "docs-listing-row",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
	const { tool } = await buildProjectedTool("app", candidate, existing, {
		toolIdOverrides: SITE_TOOL_ID_OVERRIDES,
		regenerateToolIds: true,
	});
	expect(tool).toMatchObject({
		id: existing.id,
		toolId: "list_managed_docs_sites",
		enabled: true,
		config: { transport: "rpc", endpoint: "docs/listSites" },
	});
});

describe("liveness declaration", () => {
	it("declares skipAppliedChangeRecord on liveness reports only, and clears it when removed", async () => {
		const options = {
			toolIdOverrides: {
				...WORK_HIERARCHY_TOOL_ID_OVERRIDES,
				...AGENT_TURN_TRIAGE_TOOL_ID_OVERRIDES,
			},
			kindOverrides: WORK_HIERARCHY_KIND_OVERRIDES,
		};
		const candidates = projectionCandidates({
			endpoints: [...LIVENESS_REPORT_ENDPOINTS, "workItems/settleAttempt"],
		});
		expect(candidates).toHaveLength(LIVENESS_REPORT_ENDPOINTS.size + 1);
		const projected = new Map<string, AppTool["meta"]>();
		for (const candidate of candidates) {
			const { tool, endpointPath } = await buildProjectedTool(
				"app",
				candidate,
				undefined,
				options,
			);
			projected.set(tool.toolId, tool.meta);
			expect(tool.meta?.["com.tedix/policy"]).toEqual({
				riskTier: "bounded_write",
				blastRadius: "single_resource",
				...(LIVENESS_REPORT_ENDPOINTS.has(endpointPath)
					? { skipAppliedChangeRecord: true }
					: {}),
			});
		}
		// Run steps share the Attempt heartbeat's class, so both get the same
		// per-tool call limit.
		expect(
			projected.get("append_work_attempt_steps")?.["com.tedix/policy"],
		).toEqual(
			projected.get("heartbeat_work_item_attempt")?.["com.tedix/policy"],
		);
		expect([...projected.keys()].sort()).toEqual([
			"append_work_attempt_steps",
			"claim_machine_tool_calls",
			"heartbeat_work_item_attempt",
			"report_attempt_repository_inspection",
			"report_dispatcher_health",
			"report_work_agent_session_status",
			"settle_work_item_attempt",
		]);

		// A stored row keeps no stale declaration once its endpoint leaves the set.
		const [settle] = projectionCandidates({
			endpoints: ["workItems/settleAttempt"],
		});
		const { tool } = await buildProjectedTool(
			"app",
			settle!,
			{
				toolId: "settle_work_item_attempt",
				meta: projected.get("heartbeat_work_item_attempt"),
			} as AppTool,
			options,
		);
		expect(tool.meta?.["com.tedix/policy"]).toEqual({
			riskTier: "bounded_write",
			blastRadius: "single_resource",
		});
	});
});

describe("titleFromToolId", () => {
	it.each([
		["list_gadget_tools", "List App Tools"],
		["get_gadgets", "Get Apps"],
		["run_skill_workflow", "Run Skill Workflow"],
		["__odd__", "Odd"],
	])("%s → %s", (toolId, expected) => {
		expect(titleFromToolId(toolId)).toBe(expected);
	});
});

describe("annotationsForEndpoint", () => {
	it("projects content retrieval as reads while preserving ingestion writes", async () => {
		const candidates = projectionCandidates({
			endpoints: ["content/answer", "content/search", "content/ingest"],
		});
		expect(candidates).toHaveLength(3);
		for (const candidate of candidates) {
			const { tool } = await buildProjectedTool("app", candidate);
			const read = candidate.procPath !== "ingest";
			expect(tool.writeCapability).toBe(read ? "read" : "write");
			expect(tool.annotations).toMatchObject({
				readOnlyHint: read,
				destructiveHint: false,
			});
			expect(tool.meta?.["com.tedix/policy"]).toEqual({
				riskTier: read ? "read" : "bounded_write",
				blastRadius: read ? "none" : "single_resource",
			});
		}
		expect(
			annotationsForEndpoint(
				endpoint({
					router: "other",
					procPath: "answer",
					route: { method: "POST" },
				}),
			),
		).toMatchObject({ readOnlyHint: false });
	});

	it("infers hints from the method and verb when no kind is declared", () => {
		expect(annotationsForEndpoint(listSkillsByApp)).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		});
		expect(
			annotationsForEndpoint(
				endpoint({
					router: "apps",
					procPath: "deleteApp",
					route: { method: "DELETE" },
				}),
			),
		).toEqual({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: false,
		});
		expect(
			annotationsForEndpoint(
				endpoint({
					router: "apps",
					procPath: "replaceApp",
					route: { method: "PUT" },
				}),
			),
		).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		});
		expect(
			annotationsForEndpoint(
				endpoint({ router: "seo", procPath: "researchKeywords" }),
			),
		).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: true,
		});
	});

	it("maps a declared kind and keeps the open-world allowlist", () => {
		expect(annotationsForEndpoint(listSkillsByApp, "write")).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		});
		expect(
			annotationsForEndpoint(
				endpoint({ router: "seo", procPath: "researchKeywords" }),
				"read",
			),
		).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		});
	});

	it("pins stored session source reads regardless of kind", () => {
		for (const procPath of ["listActivity", "listEvents"])
			expect(
				annotationsForEndpoint(
					endpoint({ router: "workAgentSessions", procPath }),
					"write",
				),
			).toEqual({
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
				untrustedContentHint: true,
			});
	});
});

describe("mergeGeneratedConfig", () => {
	it("derives a fresh rpc config from the endpoint and input schema", () => {
		expect(
			mergeGeneratedConfig(undefined, listSkillsByApp, {
				type: "object",
				properties: { appId: {}, tediId: {} },
			} as unknown as AppTool["inputSchema"]),
		).toEqual({
			transport: "rpc",
			endpoint: "skills/listByApp",
			responsePath: "json",
			method: "GET",
			allowExplicitTediId: true,
			allowExplicitAppId: true,
		});
	});

	it("keeps stored opt-ins and widget columns, drops everything else", () => {
		const existing = {
			toolId: "list_skills_by_app",
			config: {
				transport: "rpc",
				endpoint: "skills/listByApp",
				nativeDirect: true,
				layoutId: "skills-table",
				layoutSpec: { type: "table" },
				responseMap: { rows: "items" },
				staticOutput: { note: "kept" },
				modelSummaryTemplate: "{rows}",
				unrelated: "dropped",
				timeout: 5,
			},
		} as unknown as AppTool;
		expect(
			mergeGeneratedConfig(existing, listSkillsByApp, emptyObjectSchema),
		).toEqual({
			transport: "rpc",
			endpoint: "skills/listByApp",
			responsePath: "json",
			method: "GET",
			nativeDirect: true,
			layoutId: "skills-table",
			layoutSpec: { type: "table" },
			responseMap: { rows: "items" },
			staticOutput: { note: "kept" },
			modelSummaryTemplate: "{rows}",
		});
	});

	it("applies a widget override", () => {
		expect(
			mergeGeneratedConfig(undefined, listSkillsByApp, emptyObjectSchema, {
				layoutId: "skills-cards",
				layoutSpec: { type: "cards" },
			}),
		).toEqual({
			transport: "rpc",
			endpoint: "skills/listByApp",
			responsePath: "json",
			method: "GET",
			layoutId: "skills-cards",
			layoutSpec: { type: "cards" },
		});
	});

	it("opts the CLI's reviewed Work endpoints into native transport", () => {
		// `tedix work move` and `work accept --executor` call this natively; a
		// row without the opt-in is ineligible and the CLI refuses the call.
		const updateSpecification = endpoint({
			router: "workItems",
			procPath: "updateSpecification",
			route: { method: "POST", path: "/work-items/{id}/specification" },
		});
		expect(
			mergeGeneratedConfig(undefined, updateSpecification, emptyObjectSchema),
		).toEqual({
			transport: "rpc",
			endpoint: "workItems/updateSpecification",
			responsePath: "json",
			method: "POST",
			nativeDirect: true,
		});
		expect(
			mergeGeneratedConfig(undefined, listSkillsByApp, emptyObjectSchema),
		).not.toHaveProperty("nativeDirect");
	});

	it("floors the durable code transport timeout and keeps a longer one", () => {
		expect(
			mergeGeneratedConfig(undefined, runDurableCode, {
				type: "object",
				properties: { tediId: {} },
			} as unknown as AppTool["inputSchema"]),
		).toEqual({
			transport: "rpc",
			endpoint: "tedis/runTediDurableCode",
			responsePath: "json",
			method: "POST",
			timeout: 315_000,
			allowExplicitTediId: true,
		});
		expect(
			mergeGeneratedConfig(
				{ config: { timeout: 9_999_999 } } as unknown as AppTool,
				runDurableCode,
				emptyObjectSchema,
			),
		).toEqual({
			transport: "rpc",
			endpoint: "tedis/runTediDurableCode",
			responsePath: "json",
			method: "POST",
			timeout: 9_999_999,
		});
	});

	it("injects the caller org only for allowlisted org sub-collections", () => {
		expect(
			mergeGeneratedConfig(undefined, listMembers, emptyObjectSchema),
		).toEqual({
			transport: "rpc",
			endpoint: "members/list",
			responsePath: "json",
			method: "GET",
			injectOrganizationId: true,
		});
	});
});

describe("changedProjectionColumns", () => {
	// The function only reads columns off both rows; the fixtures carry just
	// the column under comparison.
	it("flags a stored NULL declaration the projection would classify", () => {
		const existing = { writeCapability: null } as AppTool;
		expect(
			changedProjectionColumns(existing, {
				writeCapability: "read",
			} as never),
		).toContain("writeCapability");
	});

	it("leaves a matching declaration out of the diff", () => {
		const existing = { writeCapability: "write" } as AppTool;
		expect(
			changedProjectionColumns(existing, {
				writeCapability: "write",
			} as never),
		).not.toContain("writeCapability");
	});
});

describe("projectionContractHash", () => {
	it("matches the hashes the pre-split projector produced", async () => {
		await expect(projectionContractHash(listSkillsByApp, {})).resolves.toBe(
			"bd843e3fe458c6a222696c85189b6a999262e5b6934dc2c42f694f6ed9ced1ea",
		);
		await expect(
			projectionContractHash(listSkillsByApp, {
				resolvedToolId: "list_skills_for_app",
				kindOverrides: { "skills/listByApp": "read" },
			}),
		).resolves.toBe(
			"9c823191402c3cec0d883e0d807d4e3f41f94e16de54e8309174e8e753f1b508",
		);
		await expect(
			projectionContractHash(listSkillsByApp, {
				widgetOverrides: {
					"skills/listByApp": {
						layoutId: "skills-cards",
						description: "Skill cards",
						layoutSpec: { type: "cards" },
					},
				},
			}),
		).resolves.toBe(
			"869521c32dcd467165f2b469597344df9ee17d9f21924f48c3d9b5213bd8ea88",
		);
		await expect(
			projectionContractHash(runDurableCode, {
				toolIdOverrides: {
					"tedis/runTediDurableCode": "run_tedi_durable_code",
				},
			}),
		).resolves.toBe(
			"b5d5d82fe8a490fbb2fe891caa66d5f2f9abbf43f4d384ef0f45900df8c3ca1b",
		);
		await expect(projectionContractHash(listMembers, {})).resolves.toBe(
			"807148237a360a093558f8beeb23634289a9730cf9bbbfa11bd66d7b049c3aa2",
		);
	});
});

it("projects the workspace change record export as one read-only gateway tool", async () => {
	const endpoint = resolveContractEndpoint(
		"osWorkspaces/workspaces/changeRecords",
	);
	if (!endpoint) throw new Error("Missing change record contract endpoint");
	const { tool } = await buildProjectedTool(
		"fixture-app",
		endpoint,
		undefined,
		{ toolIdOverrides: OS_TOOL_ID_OVERRIDES, kindOverrides: OS_KIND_OVERRIDES },
	);
	expect(tool.toolId).toBe("list_os_workspace_change_records");
	expect(tool.writeCapability).toBe("read");
	expect(parseToolPolicyMetadata(tool.meta)).toMatchObject({
		riskTier: "read",
		blastRadius: "none",
	});
	expect(tool.config?.transport).toBe("rpc");
});

describe("workspace draft tool risk projection", () => {
	it.each([
		["getWorkspaceDraftGrant", "read", "read", "none"],
		["getWorkspaceDraftProposal", "read", "read", "none"],
		["listWorkspaceDraftProposals", "read", "read", "none"],
		["proposeWorkspaceRevision", "write", "bounded_write", "single_resource"],
		[
			"withdrawWorkspaceDraftProposal",
			"write",
			"bounded_write",
			"single_resource",
		],
		["setWorkspaceDraftGrant", "destructive", "high_impact_write", "tenant"],
	] as const)(
		"keeps %s in its own operational policy tier",
		async (operation, capability, riskTier, blastRadius) => {
			const endpoint = resolveContractEndpoint(`skills/${operation}`);
			if (!endpoint) throw new Error("Missing draft contract endpoint");
			const { tool } = await buildProjectedTool(
				"fixture-app",
				endpoint,
				undefined,
				{ kindOverrides: SKILL_WORKFLOW_KIND_OVERRIDES },
			);
			expect(tool.writeCapability).toBe(capability);
			expect(parseToolPolicyMetadata(tool.meta)).toMatchObject({
				riskTier,
				blastRadius,
			});
			expect(tool.config?.transport).toBe("rpc");
		},
	);
});

describe("repository candidate native tool projection", () => {
	it.each([
		[
			"initializeRepositoryCandidate",
			"initialize_repository_candidate",
			"write",
		],
		["readRepositoryCandidate", "read_repository_candidate", "read"],
		["submitRepositoryCandidate", "submit_repository_candidate", "write"],
		["sealRepositoryCandidate", "seal_repository_candidate", "write"],
		["applyRepositoryCandidate", "apply_repository_candidate", "write"],
		["reconcileRepositoryCandidate", "reconcile_repository_candidate", "write"],
	] as const)(
		"projects %s without inferring publication authority",
		async (operation, name, kind) => {
			const endpoint = resolveContractEndpoint(`workItems/${operation}`);
			if (!endpoint) throw new Error("Missing repository candidate endpoint");
			const { tool } = await buildProjectedTool(
				"fixture-app",
				endpoint,
				undefined,
				{
					kindOverrides: WORK_HIERARCHY_KIND_OVERRIDES,
					toolIdOverrides: WORK_HIERARCHY_TOOL_ID_OVERRIDES,
				},
			);
			expect(tool.toolId).toBe(name);
			expect(tool.writeCapability).toBe(kind);
			expect(tool.config?.transport).toBe("rpc");
		},
	);
});

it("projects the gateway change record read as one read-only gateway tool", async () => {
	const endpoint = resolveContractEndpoint("audit/listGatewayChangeRecords");
	if (!endpoint) throw new Error("Missing change record contract endpoint");
	const { tool } = await buildProjectedTool("fixture-app", endpoint);
	expect(tool.toolId).toBe("list_gateway_change_records");
	expect(tool.writeCapability).toBe("read");
	expect(parseToolPolicyMetadata(tool.meta)).toMatchObject({
		riskTier: "read",
		blastRadius: "none",
	});
	expect(tool.config?.transport).toBe("rpc");
	expect(
		Object.keys(
			(tool.inputSchema as { properties: Record<string, unknown> }).properties,
		).sort(),
	).toEqual([
		"actorId",
		"afterSequence",
		"from",
		"limit",
		"resource",
		"subjectId",
		"until",
	]);
});

it("projects the Poppy traffic read for workspace apps", async () => {
	const endpoint = resolveContractEndpoint("audit/listPoppyDoorRequests");
	if (!endpoint) throw new Error("Missing Poppy traffic contract endpoint");
	const { tool } = await buildProjectedTool("fixture-app", endpoint);
	expect(tool.toolId).toBe("list_poppy_door_requests");
	expect(tool.writeCapability).toBe("read");
	expect(tool.config).toMatchObject({
		transport: "rpc",
		endpoint: "audit/listPoppyDoorRequests",
	});
});

it("projects the checkpoint read as one read-only gateway tool", async () => {
	const endpoint = resolveContractEndpoint(
		"audit/listGatewayChangeRecordCheckpoints",
	);
	if (!endpoint) throw new Error("Missing checkpoint contract endpoint");
	const { tool } = await buildProjectedTool("fixture-app", endpoint);
	expect(tool.toolId).toBe("list_gateway_change_record_checkpoints");
	expect(tool.writeCapability).toBe("read");
	expect(parseToolPolicyMetadata(tool.meta)).toMatchObject({
		riskTier: "read",
		blastRadius: "none",
	});
	expect(tool.config?.transport).toBe("rpc");
	expect(
		Object.keys(
			(tool.inputSchema as { properties: Record<string, unknown> }).properties,
		).sort(),
	).toEqual([
		"afterLastSequence",
		"from",
		"fromSequence",
		"limit",
		"until",
		"untilSequence",
	]);
});

it("projects the rule lifecycle as usable gateway tools", async () => {
	const candidates = projectionCandidates({ router: "rules" });
	const ids: string[] = [];
	for (const candidate of candidates) {
		const { tool } = await buildProjectedTool("fixture-app", candidate);
		ids.push(tool.toolId);
		const read = candidate.procPath === "get" || candidate.procPath === "list";
		expect(tool.annotations?.readOnlyHint).toBe(read);
		expect(tool.writeCapability).toBe(read ? "read" : "write");
	}
	expect(ids.sort()).toEqual([
		"approve_rule",
		"create_rule",
		"get_rule",
		"list_rules",
		"restore_rule",
		"retire_rule",
		"update_rule",
	]);
});
