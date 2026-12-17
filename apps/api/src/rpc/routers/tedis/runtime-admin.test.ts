import { expect, test, vi } from "vite-plus/test";
import type { BaseContext } from "./helpers";
import { agentAdminFetch } from "./runtime-admin";

function fetchAdmin(response: Response) {
	const context = {
		env: {
			SECRETS_MASTER_KEY: "test-key",
			TEDI_SERVICE: { fetch: async () => response },
		},
	} as BaseContext;
	return agentAdminFetch(context, { slug: "echo" }, "/__admin/agent-diag", {
		method: "GET",
		timeoutMs: 1000,
	});
}

test("rejects and cancels a streamed admin response over 1 MiB without Content-Length", async () => {
	const cancel = vi.fn();
	const payload = new TextEncoder().encode(
		JSON.stringify("x".repeat(1024 * 1024)),
	);
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(payload.subarray(0, 1024 * 1024));
			controller.enqueue(payload.subarray(1024 * 1024));
		},
		cancel,
	});

	await expect(fetchAdmin(new Response(body))).resolves.toEqual({
		failure: "transport_failure",
		error: "admin response too large",
	});
	expect(cancel).toHaveBeenCalledOnce();
});

test("parses an admin response exactly at the 1 MiB cap", async () => {
	const value = "é".repeat(512 * 1024 - 1);
	await expect(fetchAdmin(Response.json(value))).resolves.toEqual({
		ok: true,
		status: 200,
		json: value,
	});
});

test("preserves the status of a non-JSON admin response", async () => {
	await expect(
		fetchAdmin(new Response("unavailable", { status: 503 })),
	).resolves.toEqual({ ok: false, status: 503, json: null });
});
