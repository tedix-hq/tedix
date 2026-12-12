import { describe, expect, it, vi } from "vite-plus/test";
import { hasRequiredScope } from "../rpc/orpc-authorization";

vi.mock("cloudflare:workers", () => ({
	WorkflowEntrypoint: class {},
	// `agents/observability/ai` (the span wrapper behind `src/lib/traced-ai.ts`)
	// reads this. Empty selects the wrapper's own no-op tracer, so calls pass
	// through to the AI SDK untraced — spans are a Worker-runtime concern.
	tracing: {},
	// Artifact ownership reads its bucket name from deployment bindings at import.
	env: { TEDI_R2_BUCKET_NAME: "test-tedi-artifacts" },
}));

import { internalKernelContext } from "./kernel-goal-loop-workflow";

describe("internalKernelContext", () => {
	// `withSession` is the minimum a D1 stub needs: createContext opens one
	// session per request. An empty object used to pass here only because nothing
	// touched the binding — the same too-permissive-double trap that let a
	// db.transaction() call reach production.
	const fakeEnv = {
		DB: { withSession: () => ({ getBookmark: () => null }) },
	} as unknown as CloudflareEnv;

	it("marks the request as a service-binding call", () => {
		const context = internalKernelContext(fakeEnv, "org-1");
		expect(context.headers.get("X-Service-Binding")).toBe("true");
		expect(context.headers.get("X-Tedix-Org-Id")).toBe("org-1");
		expect(context.authType).toBe("service-binding");
		expect(context.organizationId).toBe("org-1");
		expect(context.tediScopes).toEqual(["tedis:write", "tedis:read"]);
		expect(hasRequiredScope(context, "tedis:write")).toBe(true);
		expect(hasRequiredScope(context, "tedis:read")).toBe(true);
		expect(hasRequiredScope(context, "platform:admin")).toBe(false);
	});
});
