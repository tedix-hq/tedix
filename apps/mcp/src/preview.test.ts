import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const { getAppContext, execute } = vi.hoisted(() => ({
	getAppContext: vi.fn(),
	execute: vi.fn(),
}));

vi.mock("./mcp/server-factory", () => ({ getAppContext }));
vi.mock("./mcp/handler", () => ({
	createToolHandler: () => ({ execute, buildStructuredContent: vi.fn() }),
}));
vi.mock("./mcp/server-widget-csp", () => ({ fetchWidgetHtmlForApp: vi.fn() }));

import { handlePreviewRequest } from "./preview";

const app = { id: "app-1", slug: "acme" } as never;
const env = {} as CloudflareEnv;

function call(args: string) {
	const url = new URL("https://acme.mcp.tedix.tech/_preview");
	url.searchParams.set("tool", "show_card");
	url.searchParams.set("args", args);
	return handlePreviewRequest(new Request(url), url, app, env);
}

beforeEach(() => {
	getAppContext.mockResolvedValue({
		app: { id: "app-1" },
		capabilities: {},
		metadata: null,
		tools: [{ toolId: "show_card", widgetKey: "card", config: {} }],
	});
});
afterEach(() => vi.restoreAllMocks());

describe("handlePreviewRequest failures", () => {
	it.each(["[]", "1", "null", '"x"'])(
		"rejects non-object args %s",
		async (a) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const res = await call(a);
			expect(res.status).toBe(400);
			expect(execute).not.toHaveBeenCalled();
			expect(warn.mock.calls[0]?.[0]).toMatchObject({
				component: "mcp.preview",
				event: "preview.args_not_object",
			});
		},
	);

	it.each([
		[403, 403],
		[500, 502],
		[503, 502],
	])("returns %i from the tool as HTTP %i", async (status, expectedStatus) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		execute.mockResolvedValue({
			status,
			data: { error: "secret-detail" },
		});
		const res = await call("{}");
		expect(res.status).toBe(expectedStatus);
		expect(await res.text()).not.toContain("secret-detail");
		expect(warn.mock.calls[0]?.[0]).toMatchObject({
			event: "preview.tool_error_status",
			status,
		});
	});

	it("returns 502 and hides a thrown message from the response and log", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		execute.mockRejectedValue(new Error("token=abc123"));
		const res = await call("{}");
		expect(res.status).toBe(502);
		expect(await res.text()).toBe("Tool execution failed.");
		expect(error.mock.calls[0]?.[0]).toMatchObject({
			event: "preview.tool_execution_failed",
		});
		expect(JSON.stringify(error.mock.calls)).not.toContain("abc123");
	});
});
