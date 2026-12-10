import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { buildRunWebMcpTools } from "@/components/run-webmcp-tools";
import type { ModelContextLike } from "@tedix/webmcp-core/model-context";
import {
	registerWebMcpScope,
	setModelContextResolverForTests,
	webMcpRegisteredToolNames,
} from "@tedix/webmcp-core/registry";

vi.mock("@/lib/api", () => ({ osApi: {} }));

const RUN_ID = "9c1e5b7a-3d2f-4e6a-8b1c-0d9e8f7a6b5c";

afterEach(() => {
	setModelContextResolverForTests(null);
});

describe("buildRunWebMcpTools", () => {
	it("marks every tool as a read of untrusted content with no arguments", () => {
		const built = buildRunWebMcpTools(RUN_ID);
		expect(built).toHaveLength(3);
		for (const tool of built) {
			expect(tool.annotations, tool.name).toEqual({
				readOnlyHint: true,
				untrustedContentHint: true,
			});
			expect(
				(tool.inputSchema as { properties?: object }).properties,
				tool.name,
			).toEqual({});
		}
	});

	it("registers the three run-scoped tools under an id-keyed scope", () => {
		const context: ModelContextLike = { registerTool: () => {} };
		setModelContextResolverForTests(() => context);
		const dispose = registerWebMcpScope(
			`run:${RUN_ID}`,
			buildRunWebMcpTools(RUN_ID),
		);
		expect(webMcpRegisteredToolNames()).toEqual([
			"get_current_run",
			"list_current_run_steps",
			"explain_current_run",
		]);
		dispose();
	});
});
