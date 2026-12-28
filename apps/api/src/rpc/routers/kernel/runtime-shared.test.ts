import { describe, expect, it } from "vite-plus/test";
import { withTimeout } from "@tedix/worker-kit/with-timeout";
import { buildDelegationFailureEnvelope } from "./delegation-failure-envelope";
import { buildInternalServiceBindingContext } from "./internal-service-binding-context";
import {
	boundedArgsJson,
	homeRunProgress,
	isRemoteD1TransportError,
	resolveOrganizationId,
} from "./runtime-shared";

describe("withTimeout", () => {
	it("leaves the dispatched child executable after the parent stops waiting", async () => {
		const child = Promise.withResolvers<string>();
		await expect(withTimeout(child.promise, 1, "parent")).rejects.toThrow(
			"timed out",
		);
		child.resolve("child result");
		await expect(child.promise).resolves.toBe("child result");
	});
});

describe("isRemoteD1TransportError", () => {
	it("recognizes a lost connection in a cyclic cause chain", () => {
		const outer = new Error("Query failed");
		const inner = new Error("D1_ERROR: Network connection lost", {
			cause: outer,
		});
		Object.assign(outer, { cause: inner });
		expect(isRemoteD1TransportError(outer)).toBe(true);
	});

	it("does not treat a non-D1 gateway error as a retryable D1 read", () => {
		expect(
			isRemoteD1TransportError(
				new Error("Failed to parse body as JSON, got: error code: 502"),
			),
		).toBe(false);
	});
});

describe("homeRunProgress", () => {
	it.each(["failed", "partial"] as const)(
		"surfaces why the child stopped on a %s run",
		(status) => {
			const stopDetail = "Provider-call limit reached";
			expect(
				homeRunProgress({ eventCount: 40, status, stopDetail }).detail,
			).toContain(stopDetail);
		},
	);
});

describe("resolveOrganizationId", () => {
	it("refuses an unscoped tenant caller naming an organization", () => {
		expect(() =>
			resolveOrganizationId(
				{ authType: "user" } as Parameters<typeof resolveOrganizationId>[0],
				"org-2",
			),
		).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
	});

	it("refuses a caller requesting an organization outside its scope", () => {
		expect(() =>
			resolveOrganizationId(
				{ organizationId: "org-1" } as Parameters<
					typeof resolveOrganizationId
				>[0],
				"org-2",
			),
		).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
	});
});

describe("boundedArgsJson", () => {
	it("bounds the size of an oversized transcript preview", () => {
		const preview = boundedArgsJson({ value: "x".repeat(1000) }, 20);
		expect(preview.length).toBeLessThanOrEqual(21);
	});
});

describe("buildInternalServiceBindingContext", () => {
	it("binds delegation to the target organization without the caller's authority", () => {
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
		const result = buildInternalServiceBindingContext(base, "org-target");
		expect(result.organizationId).toBe("org-target");
		expect(result.authType).toBe("service-binding");
		expect(result.tediScopes).toEqual(["tedis:write"]);
		expect(result.headers.get("X-Service-Binding")).toBe("true");
		expect(result.headers.get("X-Tedix-Org-Id")).toBe("org-target");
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
		).toMatchObject({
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
});
