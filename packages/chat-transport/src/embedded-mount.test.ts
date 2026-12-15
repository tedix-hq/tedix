import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	type EmbeddedCapabilityAdapter,
	type EmbeddedRoot,
} from "./embedded-capability";
import { EMBEDDED_STREAM_CURSOR_REJECTED } from "./embedded-contract";
import { mountEmbeddedCapability } from "./embedded-mount";
const factory = vi.hoisted(() => vi.fn());
vi.mock("capnweb", async (original) => ({
	...(await original<typeof import("capnweb")>()),
	newWorkersWebSocketRpcResponse: factory,
}));
const roots: EmbeddedRoot[] = [];
function request(
	origin: string | null = "https://host.example",
	method = "GET",
	upgrade = "websocket",
) {
	const headers = new Headers({ Upgrade: upgrade });
	if (origin !== null) headers.set("Origin", origin);
	return new Request("https://runtime.example/embedded", { method, headers });
}
function mounted(adapter = {} as EmbeddedCapabilityAdapter) {
	mountEmbeddedCapability(request(), adapter);
	const [, root, options] = factory.mock.calls.at(-1)! as [
		Request,
		EmbeddedRoot,
		{ onSendError(error: unknown): Error },
	];
	return { root, sanitize: options.onSendError };
}
beforeEach(() => {
	factory.mockReset().mockImplementation((_request, root) => {
		roots.push(root);
		return new Response(null);
	});
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
	for (const root of roots.splice(0)) root[Symbol.dispose]();
	vi.restoreAllMocks();
});
describe("embedded mount RPC boundary", () => {
	it("sanitizes arbitrary error details", () => {
		const error = new Error(
			`${EMBEDDED_STREAM_CURSOR_REJECTED}: private details`,
		);
		expect(mounted().sanitize(error).message).toBe(
			"The embedded capability call failed.",
		);
	});
	it("logs RPC status for failures but not session expiry as an error", () => {
		const { sanitize } = mounted();
		expect(sanitize(new Error("Session expired")).message).toBe(
			"Session expired",
		);
		expect(console.error).not.toHaveBeenCalled();
		const failure = Object.assign(
			new Error("RPC tediApprovals/list failed (403)"),
			{ name: "RpcCallError", status: 403 },
		);
		expect(sanitize(failure).message).toBe(
			"The embedded capability call failed.",
		);
		expect(console.error).toHaveBeenCalledWith(
			"[embedded-capn] request failed",
			expect.objectContaining({ name: "RpcCallError", status: 403 }),
		);
	});
	it("rejects a non-https origin before mounting", () => {
		expect(
			mountEmbeddedCapability(
				request("http://host.example"),
				{} as EmbeddedCapabilityAdapter,
			).status,
		).toBe(403);
		expect(factory).not.toHaveBeenCalled();
	});
});
