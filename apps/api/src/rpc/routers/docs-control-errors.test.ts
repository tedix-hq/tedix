import { describe, expect, it } from "vite-plus/test";
import { callDocsMcpTool } from "./docs";

/** Upstream text that must never reach a Docs caller. */
const LEAK = "upstream docs-studio.internal stack Bearer sk_live_secret";

function call(reply: (id: unknown) => Response) {
	return callDocsMcpTool({
		fetch: async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as { id: unknown };
			return reply(body.id);
		},
		organizationSlug: "acme",
		headers: { "X-Tedix-Delegated-Scope": "mcp:content.read" },
		name: "list_docs_sites",
		args: {},
	});
}

async function rejection(reply: (id: unknown) => Response) {
	try {
		await call(reply);
	} catch (error) {
		return error as { code: string; message: string };
	}
	throw new Error("expected the Docs call to fail");
}

describe("Docs transport failures", () => {
	it.each([
		[401, "UNAUTHORIZED"],
		[403, "FORBIDDEN"],
		[404, "NOT_FOUND"],
		[409, "CONFLICT"],
		[429, "TOO_MANY_REQUESTS"],
		[500, "BAD_GATEWAY"],
	])(
		"maps HTTP %i to %s without leaking upstream details",
		async (status, code) => {
			const error = await rejection(() => new Response(LEAK, { status }));
			expect(error.code).toBe(code);
			expect(error.message).not.toMatch(/docs-studio|stack|Bearer|sk_live/);
			expect(error.message).not.toContain(String(status));
		},
	);

	it("hides a JSON-RPC protocol error's upstream message", async () => {
		const error = await rejection((id) =>
			Response.json({
				jsonrpc: "2.0",
				id,
				error: { code: -32603, message: LEAK },
			}),
		);
		expect(error.code).toBe("BAD_GATEWAY");
		expect(error.message).not.toMatch(/docs-studio|stack|Bearer|sk_live/);
	});
});
