import { describe, expect, it, vi } from "vite-plus/test";
import { withCoreStore } from "@tedix/db/core-store/scope";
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
	const env = {
		CORE_DATABASE_URL: "postgres://unused/tedix",
	} as unknown as CloudflareEnv;

	it("marks the request as a service-binding call", async () => {
		// The workflow step owns the store scope this context reads from.
		const context = await withCoreStore(env, () =>
			internalKernelContext(env, "org-1"),
		);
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
