import { parseToolPolicyMetadata } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	resolveContractEndpoint,
	type ResolvedContractEndpoint,
} from "@tedix/api-contract/utils/contract-routers";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import {
	annotationsForEndpoint,
	buildProjectedTool,
	projectionContractHash,
	sha256,
} from "./tool-schema-projection";
import { contractProjectionOverrides } from "./tool-schema-overrides";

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

describe("annotationsForEndpoint", () => {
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

describe("workspace draft tool risk projection", () => {
	it.each([
		["getWorkspaceDraftGrant", "read", "read", "none"],
		["proposeWorkspaceRevision", "write", "bounded_write", "single_resource"],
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
				contractProjectionOverrides("skills"),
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

it("projects the Work specification input and recovery instructions to MCP", async () => {
	const endpoint = resolveContractEndpoint("workItems/updateSpecification");
	if (!endpoint) throw new Error("Missing Work specification endpoint");
	const { tool } = await buildProjectedTool("fixture-app", endpoint);
	expect(tool.description).toContain("Use description for the brief");
	expect(tool.description).toContain("doneLooksLike for the done-when");
	expect(tool.description).toContain("On CONFLICT, re-read the Work once");
	expect(tool.description).toContain(
		"Never resend the same stale request or loop",
	);
});
