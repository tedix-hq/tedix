import { describe, expect, it, vi } from "vite-plus/test";
import {
	correlatedErrorResponse,
	traceIdFromHeaders,
} from "./request-correlation";

const traceId = "12345678-1234-4321-9876-123456789abc";
const smallBody = '{"json":{"code":"INTERNAL_SERVER_ERROR"}}';

describe("correlatedErrorResponse", () => {
	it.each([
		["5 MiB", JSON.stringify("x".repeat(5 * 1024 * 1024 - 2)), true],
		["unknown length", smallBody, false],
	] as const)(
		"passes through a JSON 500 body with %s without inspecting it",
		async (_, body, knownLength) => {
			const headers = new Headers({ "content-type": "application/json" });
			if (knownLength) headers.set("content-length", String(body.length));
			const response = new Response(body, { status: 500, headers });
			const clone = vi.spyOn(response, "clone");

			const result = await correlatedErrorResponse(response, traceId);

			expect(clone).not.toHaveBeenCalled();
			expect(response.bodyUsed).toBe(false);
			expect(result.body).toBe(response.body);
			expect(result.status).toBe(500);
			expect(traceIdFromHeaders(result.headers)).toBe(traceId);
			expect(result.headers.get("content-length")).toBe(
				headers.get("content-length"),
			);
			expect(await result.text()).toBe(body);
		},
	);

	it("still rewrites a small oRPC error with a declared length", async () => {
		const response = new Response(smallBody, {
			status: 500,
			headers: {
				"content-type": "application/json",
				"content-length": String(smallBody.length),
			},
		});

		const result = await correlatedErrorResponse(response, traceId);

		expect(result.headers.has("content-length")).toBe(false);
		expect(await result.json()).toEqual({
			json: { code: "INTERNAL_SERVER_ERROR", data: { traceId } },
		});
	});

	it("does not rewrite an oversized oRPC body with an understated length", async () => {
		const body = smallBody.padEnd(64 * 1024 + 1);
		const response = new Response(body, {
			status: 500,
			headers: {
				"content-type": "application/json",
				"content-length": String(smallBody.length),
			},
		});

		const result = await correlatedErrorResponse(response, traceId);

		expect(traceIdFromHeaders(result.headers)).toBe(traceId);
		expect(await result.text()).toBe(body);
	});
});
