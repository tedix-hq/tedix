import { describe, expect, it } from "vite-plus/test";
import { buildDelegationFailureEnvelope } from "./delegation-failure-envelope";
import { buildInternalServiceBindingContext } from "./internal-service-binding-context";
import {
	boundedArgsJson,
	errorMessage,
	homeRunProgress,
	isRemoteD1TransportError,
	resolveOrganizationId,
	sanitizeAgentTurnKey,
	withTimeout,
} from "./runtime-shared";

describe("withTimeout", () => {
	it("leaves the dispatched child executable after the parent stops waiting", async () => {
		let startChild!: () => void;
		let childExecuted = false;
		const queuedChild = new Promise<void>((resolve) => {
			startChild = resolve;
		}).then(() => {
			childExecuted = true;
		});
		await expect(withTimeout(queuedChild, 1, "parent")).rejects.toThrow(
			"timed out",
		);
		expect(childExecuted).toBe(false);
		startChild();
		await queuedChild;
		expect(childExecuted).toBe(true);
	});
});

describe("errorMessage", () => {
	it("stops at a cyclic cause chain instead of overflowing the stack", () => {
		const self = new Error("self loop");
		Object.assign(self, { cause: self });
		const outer = new Error("D1_ERROR: Network connection lost");
		const inner = new Error("inner", { cause: outer });
		Object.assign(outer, { cause: inner });
		expect(errorMessage(self)).toBe("self loop");
		expect(errorMessage(outer)).toBe("D1_ERROR: Network connection lost inner");
		expect(isRemoteD1TransportError(outer)).toBe(true);
	});
});

describe("D1 fail-soft classifiers", () => {
	const connLost = new Error("D1_ERROR: Network connection lost");
	const unrelated = new Error("some other failure");
	const transport502 = new Error(
		"Failed query: select ... D1_ERROR: Failed to parse body as JSON, got: error code: 502",
	);

	it("classifies transient remote-D1 transport errors (both observed shapes)", () => {
		expect(isRemoteD1TransportError(connLost)).toBe(true);
		expect(isRemoteD1TransportError(transport502)).toBe(true);
		expect(isRemoteD1TransportError(unrelated)).toBe(false);
		// A 502-ish message WITHOUT the D1_ERROR marker is not a D1 transport flake.
		expect(
			isRemoteD1TransportError(
				new Error("Failed to parse body as JSON, got: error code: 502"),
			),
		).toBe(false);
	});
});

describe("homeRunProgress", () => {
	it("carries the child's stop reason as the detail of a failed or partial run", () => {
		expect(
			homeRunProgress({
				eventCount: 40,
				status: "failed",
				stopDetail:
					"Stopped after 17 steps: per-turn cumulative input-token ceiling reached",
			}),
		).toEqual({
			current: 100,
			detail:
				"Stopped after 17 steps: per-turn cumulative input-token ceiling reached",
			label: "Failed",
			total: 100,
		});
		expect(
			homeRunProgress({
				eventCount: 40,
				status: "partial",
				stopDetail: "Stopped after 10 steps: provider-call ceiling reached",
			}),
		).toEqual({
			current: 100,
			detail:
				"Partial result — Stopped after 10 steps: provider-call ceiling reached; continuation required",
			label: "Partial",
			total: 100,
		});
	});
});

describe("resolveOrganizationId", () => {
	const ctx = (organizationId?: string) =>
		({ organizationId }) as unknown as Parameters<
			typeof resolveOrganizationId
		>[0];

	it("throws when no org is resolvable", () => {
		expect(() => resolveOrganizationId(ctx(undefined))).toThrow();
	});

	it("refuses an unscoped tenant caller naming an organization", () => {
		expect(() =>
			resolveOrganizationId(
				{ authType: "user" } as Parameters<typeof resolveOrganizationId>[0],
				"org-2",
			),
		).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
	});

	it("throws when the requested org differs from context", () => {
		expect(() => resolveOrganizationId(ctx("org-1"), "org-2")).toThrow(
			"Use the authenticated organization UUID org-1, or omit organizationId to use the current scope. Organization slugs are not accepted here.",
		);
	});
});

describe("boundedArgsJson", () => {
	it("truncates oversized payloads with an ellipsis", () => {
		const big = boundedArgsJson({ value: "x".repeat(1000) }, 20);
		expect(big.endsWith("…")).toBe(true);
		expect(big.length).toBe(21);
	});
});

describe("sanitizeAgentTurnKey / predictAgentRunId", () => {
	it("rejects an empty turn key", () => {
		expect(() => sanitizeAgentTurnKey("   ")).toThrow();
	});
});

describe("buildInternalServiceBindingContext", () => {
	it("stamps the service-binding identity, enqueue scope, and org header", () => {
		const base = {
			organizationId: "org-orig",
			authType: "user",
		} as unknown as Parameters<typeof buildInternalServiceBindingContext>[0];
		const result = buildInternalServiceBindingContext(base, "org-target");
		expect(result.organizationId).toBe("org-target");
		expect(result.authType).toBe("service-binding");
		expect(result.tediScopes).toEqual(["tedis:write"]);
		expect(result.headers.get("X-Service-Binding")).toBe("true");
		expect(result.headers.get("X-Tedix-Org-Id")).toBe("org-target");
	});

	it("drops the calling person's credentials and permissions", () => {
		// An approver's request dispatching someone else's delegation.
		const base = {
			organizationId: "org-orig",
			authType: "user",
			user: { sub: "approver-sub", permissions: ["os:approve"] },
			userId: "user-approver",
			userRole: "owner",
			userPermissionOverrides: ["secrets:manage"],
			crossTenantOverrideActive: true,
			oidcScopes: ["tedis:write"],
			factoryOperatorApproval: { requestId: "req-1", userId: "user-approver" },
			apiKey: { id: "key-1", organizationId: "org-orig", name: "k" },
			serviceAccount: { clientId: "client-1" },
			descopeUserId: "approver-sub",
		} as unknown as Parameters<typeof buildInternalServiceBindingContext>[0];
		const result = buildInternalServiceBindingContext(base, "org-orig");
		for (const field of [
			"user",
			"userId",
			"userRole",
			"userPermissionOverrides",
			"crossTenantOverrideActive",
			"oidcScopes",
			"factoryOperatorApproval",
			"apiKey",
			"serviceAccount",
		])
			expect(result).not.toHaveProperty(field);
		// Provenance only, never authority under a service binding.
		expect(result.descopeUserId).toBe("approver-sub");
	});
});

describe("buildDelegationFailureEnvelope", () => {
	it("marks transport dispatch failures retryable", () => {
		expect(
			buildDelegationFailureEnvelope({
				reason: "dispatch_failed",
				error: "Network connection lost.",
			}),
		).toEqual({
			ok: false,
			status: "failed",
			reason: "dispatch_failed",
			error: "Network connection lost.",
			retryable: true,
			childStillRunning: false,
		});
	});

	it("marks a preflight-unreachable runtime as not retryable", () => {
		const envelope = buildDelegationFailureEnvelope({
			reason: "runtime_unavailable",
			error: "tedi is stopped",
		});
		expect(envelope.retryable).toBe(false);
		expect(envelope.childStillRunning).toBe(false);
	});

	it("withholds retry advice while the child may still execute", () => {
		expect(
			buildDelegationFailureEnvelope({
				reason: "dispatch_failed",
				error: "timeout",
				childStillRunning: true,
			}).retryable,
		).toBe(false);
	});
});
