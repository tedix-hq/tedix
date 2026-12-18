import { describe, expect, it } from "vite-plus/test";
import { AGENT_BROWSER_CHAT_TOOLS } from "@tedix/api-contract/schemas/agent-browser-chat";
import { ReadHomeRunEventsInputSchema } from "@tedix/api-contract/schemas/kernel-run-trace";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import { isMcpToolVisibleToCaller } from "@tedix/mcp-shared/auth/tool-scopes";
import { jsonSchemaToInputSchema } from "./utils/schema";

describe("home surface tools", () => {
	const tools = buildHomeSurfaceTools();

	it("requires the memory admin scope to import a bundle", () => {
		const tool = tools.find(
			(entry) => entry.toolId === "home__import_memory_bundle",
		)!;
		const canImport = (scopes: string[]) =>
			isMcpToolVisibleToCaller(
				tool,
				"home",
				undefined,
				{ authType: "oauth", scopes },
				{ fallbackOnAuthenticatedAuthMode: true },
			);
		expect(canImport(["mcp:memory.write"])).toBe(false);
		expect(canImport(["mcp:memory.admin"])).toBe(true);
	});

	it("keeps the run-set read on Home without exposing the async canary", () => {
		const toolIds = tools.map((tool) => tool.toolId);
		expect(toolIds).toContain("home__read_home_run_set");
		expect(toolIds).not.toContain("home__run_async_task_canary");
	});

	it("rejects oversized Home run event pages at both tool and RPC validation", () => {
		const tool = tools.find(
			(entry) => entry.toolId === "home__read_home_run_events",
		)!;
		const validateToolInput = jsonSchemaToInputSchema(tool.inputSchema, {
			toolId: tool.toolId,
			lenient: false,
		})["~standard"].validate;
		const input = { runId: "home-run" };

		for (const limit of [201, 100_000]) {
			expect(validateToolInput({ ...input, limit })).toHaveProperty("issues");
			expect(
				ReadHomeRunEventsInputSchema.safeParse({ ...input, limit }).success,
			).toBe(false);
		}
		for (const validInput of [input, { ...input, limit: 200 }]) {
			expect(validateToolInput(validInput)).not.toHaveProperty("issues");
			expect(ReadHomeRunEventsInputSchema.safeParse(validInput).success).toBe(
				true,
			);
		}
	});

	it.each([
		"home__list_kernel_trace_bundles",
		"home__read_delegated_tedi_traces",
	])("bounds every string input on %s", (toolId) => {
		const tool = tools.find((entry) => entry.toolId === toolId)!;
		const stringProperties = Object.entries(
			tool.inputSchema.properties ?? {},
		).filter(
			([, property]) => isRecord(property) && property.type === "string",
		);
		expect(stringProperties.length).toBeGreaterThan(0);
		for (const [name, property] of stringProperties) {
			expect(property, name).toMatchObject({ minLength: 1, maxLength: 128 });
		}
	});

	it("requires the memory read scope for organization revision history", () => {
		const tool = tools.find(
			(entry) => entry.toolId === "home__list_memory_revisions",
		)!;
		const canRead = (scopes: string[]) =>
			isMcpToolVisibleToCaller(
				tool,
				"home",
				undefined,
				{ authType: "oauth", scopes },
				{
					fallbackOnAuthenticatedAuthMode: true,
				},
			);
		expect(canRead(["mcp:work.read"])).toBe(false);
		expect(canRead(["mcp:memory.read"])).toBe(true);
	});

	it("serves the compact view from the base read tools, not separate tools", () => {
		for (const name of [
			"read_home_messages",
			"read_home_run",
			"read_home_run_set",
			"read_child_run_tree",
		]) {
			const base = tools.find((entry) => entry.toolId === `home__${name}`)!;
			expect(base.inputSchema.properties).toHaveProperty("view");
			const retired = tools.find(
				(entry) => entry.toolId === `home__${name}_compact`,
			)!;
			expect(retired.config?._retiredAliasOf).toBe(base.toolId);
		}
		expect(
			tools
				.filter((entry) => entry.config?._retiredAliasOf === undefined)
				.map((entry) => entry.toolId)
				.filter((toolId) => toolId.endsWith("_compact")),
		).toEqual([]);
	});

	it("never carries a tedi identity (org resolves from caller header)", () => {
		// read_delegated_tedi_traces takes a `tediId` INPUT that references the
		// delegated tedi whose bundles to read — not the caller's identity. It is
		// safe under the same invariants as every other home tool: allowExplicitTediId
		// stays false (so a tedi caller is force-scoped to itself by
		// enforceContextParams; a human operator's reference passes through), and the
		// harness/listTraceBundles endpoint authorizes it via requireTediAccess (org
		// membership). The static-identity checks below still apply to it.
		const REFERENCES_DELEGATED_TEDI = new Set([
			"home__read_delegated_tedi_traces",
		]);
		for (const tool of tools) {
			const config = tool.config as Record<string, unknown>;
			if (
				tool.toolId === "home__read_turn_context" ||
				tool.toolId === "home__read_work_boundary"
			) {
				expect(config).toEqual({
					transport: "projection",
					endpoint:
						tool.toolId === "home__read_turn_context"
							? "hooks/readTurnContext"
							: "hooks/readWorkBoundary",
					_aggregateNamespace: "home",
				});
			} else {
				expect(config.transport).toBe("rpc");
				expect(config.allowExplicitTediId).toBe(false);
			}
			// No tedi static params: home is not modeled under a tedi.
			expect(config._aggregateTediId).toBeUndefined();
			expect(
				(config.staticParams as { tediId?: unknown })?.tediId,
			).toBeUndefined();
			expect(config._aggregateNamespace).toBe("home");
			// No organizationId param advertised — org rides X-Tedix-Org-Id.
			const props = tool.inputSchema.properties ?? {};
			expect(props.organizationId).toBeUndefined();
			if (!REFERENCES_DELEGATED_TEDI.has(tool.toolId)) {
				expect(props.tediId).toBeUndefined();
			}
		}
	});
});

describe("home write tools are fail-closed without the write scope", () => {
	const tools = buildHomeSurfaceTools();
	const byId = new Map(tools.map((tool) => [tool.toolId, tool]));
	// The Code Mode authorization path resolves inner-tool scopes with
	// fallbackOnAuthenticatedAuthMode — the seam where a scopeless caller is
	// actually denied (apps/mcp/src/mcp/codemode-auth.ts).
	const CODE_MODE = { fallbackOnAuthenticatedAuthMode: true } as const;
	// Work Item writes use the dedicated collaboration capability.
	const WRITE_SCOPE: Record<string, string> = {
		home__create_work_item: "mcp:work.write",
		home__update_work_item: "mcp:work.write",
		home__accept_work_item: "mcp:work.admin",
		home__complete_work_item: "mcp:work.write",
		home__cancel_work_item: "mcp:work.write",
		home__retry_home_run: "mcp:tedis.write",
		home__verify_saved_gateway: "mcp:work.write",
	};

	it("denies an unauthenticated or scopeless caller, and a caller holding only an unrelated scope", () => {
		for (const id of Object.keys(WRITE_SCOPE)) {
			const tool = byId.get(id)!;
			// No identity at all → fail-closed.
			expect(
				isMcpToolVisibleToCaller(tool, "home", undefined, {}, CODE_MODE),
				id,
			).toBe(false);
			// Authenticated but no scopes → fail-closed.
			expect(
				isMcpToolVisibleToCaller(
					tool,
					"home",
					undefined,
					{ authType: "oauth", scopes: [] },
					CODE_MODE,
				),
				id,
			).toBe(false);
			// A read-only scope is not a write grant → still denied.
			expect(
				isMcpToolVisibleToCaller(
					tool,
					"home",
					undefined,
					{ authType: "oauth", scopes: ["mcp:observe"] },
					CODE_MODE,
				),
				id,
			).toBe(false);
		}
	});
});
