import { describe, expect, it } from "vite-plus/test";
import { ReadHomeRunEventsInputSchema } from "@tedix/api-contract/schemas/kernel-run-trace";
import { isMcpToolVisibleToCaller } from "@tedix/mcp-shared/auth/tool-scopes";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import { jsonSchemaToInputSchema } from "./utils/schema";

describe("home surface tools", () => {
	const tools = buildHomeSurfaceTools();
	const byId = new Map(tools.map((tool) => [tool.toolId, tool]));

	function visible(toolId: string, scopes?: string[]) {
		return isMcpToolVisibleToCaller(
			byId.get(toolId)!,
			"home",
			undefined,
			scopes ? { authType: "oauth", scopes } : {},
			{ fallbackOnAuthenticatedAuthMode: true },
		);
	}

	it.each([
		["home__import_memory_bundle", "mcp:memory.write", "mcp:memory.admin"],
		["home__list_memory_revisions", "mcp:work.read", "mcp:memory.read"],
	])("%s denies %s and allows %s", (id, denied, allowed) => {
		expect(visible(id, [denied])).toBe(false);
		expect(visible(id, [allowed])).toBe(true);
	});

	it("denies Home writes to anonymous, scopeless and unrelated-scope callers", () => {
		for (const id of [
			"home__create_work_item",
			"home__update_work_item",
			"home__accept_work_item",
			"home__complete_work_item",
			"home__cancel_work_item",
			"home__retry_home_run",
			"home__verify_saved_gateway",
		]) {
			expect(visible(id), id).toBe(false);
			expect(visible(id, []), id).toBe(false);
			expect(visible(id, ["mcp:observe"]), id).toBe(false);
		}
	});

	it("keeps the async canary private", () => {
		expect(byId.has("home__run_async_task_canary")).toBe(false);
	});

	function validator(toolId: string) {
		return jsonSchemaToInputSchema(byId.get(toolId)!.inputSchema, {
			toolId,
			lenient: false,
		})["~standard"].validate;
	}

	it("bounds Home run event pages at both tool and RPC validation", () => {
		const validate = validator("home__read_home_run_events");
		const oversized = { runId: "home-run", limit: 201 };
		expect(validate(oversized)).toHaveProperty("issues");
		expect(ReadHomeRunEventsInputSchema.safeParse(oversized).success).toBe(
			false,
		);
		for (const input of [
			{ runId: "home-run" },
			{ runId: "home-run", limit: 200 },
		]) {
			expect(validate(input)).not.toHaveProperty("issues");
			expect(ReadHomeRunEventsInputSchema.safeParse(input).success).toBe(true);
		}
	});

	it.each([
		["home__list_kernel_trace_bundles", { runId: "r", harnessVersionId: "v" }],
		[
			"home__read_delegated_tedi_traces",
			{ tediId: "t", runId: "r", harnessVersionId: "v" },
		],
	] as const)("bounds trace identifiers on %s", (id, input) => {
		const validate = validator(id);
		expect(validate(input)).not.toHaveProperty("issues");
		for (const name of Object.keys(input)) {
			const check = (length: number) =>
				validate({ ...input, [name]: "x".repeat(length) });
			expect(check(0), name).toHaveProperty("issues");
			expect(check(128), name).not.toHaveProperty("issues");
			expect(check(129), name).toHaveProperty("issues");
		}
	});

	it("keeps compact reads available through base tools and retired aliases", () => {
		for (const name of [
			"read_home_messages",
			"read_home_run",
			"read_home_run_set",
			"read_child_run_tree",
		]) {
			const base = byId.get(`home__${name}`)!;
			expect(base.inputSchema.properties).toHaveProperty("view");
			expect(byId.get(`home__${name}_compact`)?.config?._retiredAliasOf).toBe(
				base.toolId,
			);
		}
		expect(
			tools.filter(
				(tool) =>
					tool.toolId.endsWith("_compact") && !tool.config?._retiredAliasOf,
			),
		).toEqual([]);
	});

	it("keeps organization and caller identity out of Home tool inputs", () => {
		for (const { toolId, config, inputSchema } of tools) {
			expect(config?._aggregateNamespace, toolId).toBe("home");
			expect(config?._aggregateTediId, toolId).toBeUndefined();
			expect(config?.staticParams ?? {}, toolId).not.toHaveProperty("tediId");
			if (
				toolId === "home__read_turn_context" ||
				toolId === "home__read_work_boundary"
			) {
				expect(config?.transport, toolId).toBe("projection");
				expect(config?.allowExplicitTediId, toolId).toBeUndefined();
			} else {
				expect(config?.allowExplicitTediId, toolId).toBe(false);
			}
			expect(inputSchema.properties?.organizationId, toolId).toBeUndefined();
			// Delegated traces reference the target tedi, independent of caller identity.
			if (toolId !== "home__read_delegated_tedi_traces") {
				expect(inputSchema.properties?.tediId, toolId).toBeUndefined();
			}
		}
	});
});
