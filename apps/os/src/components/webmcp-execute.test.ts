// @vitest-environment node
import { expect, it } from "vite-plus/test";
import { toWebMcpFailure } from "@/components/webmcp-execute";

/**
 * Structural fake of the oRPC v2 client `ORPCError`; `@orpc/client` is not a
 * declared dependency of apps/os. It mirrors the wire envelope from the OS
 * worker's `refuseApi` and the API's `createError`.
 */
class FakeOrpcError extends Error {
	readonly name = "ORPCError" as const;
	readonly defined = true;
	readonly data = undefined;
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

it("maps a session-loss failure to the stable retryable context_unavailable result", () => {
	const result = toWebMcpFailure(
		new FakeOrpcError("UNAUTHORIZED", "Authentication required."),
	);
	expect(result.isError).toBe(true);
	expect(result.structuredContent).toEqual({
		error: "context_unavailable",
		retryable: true,
		detail: "Authentication required.",
	});
});
