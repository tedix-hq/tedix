import { describe, expect, it } from "vite-plus/test";
import { ApiKeySchema } from "./organization-api-keys";

describe("API key creation and public metadata", () => {
	const organizationId = "00000000-0000-4000-8000-000000000001";
	it("projects public metadata without exposing stored private or historical configuration", () => {
		const publicKey = {
			id: "00000000-0000-4000-8000-000000000002",
			organizationId,
			name: "Automation",
			description: null,
			keyPreview: "...12345678",
			scopes: ["apps:read"],
			descopeClientId: null,
			environment: "live",
			lastUsedAt: null,
			requestsThisMonth: 0,
			totalRequests: 0,
			ipAllowlist: ["192.0.2.1/32"],
			expiresAt: "2027-01-01T00:00:00.000Z",
			status: "active",
			rotatedAt: null,
			rotationScheduleDays: 30,
			previousKeyExpiresAt: null,
			revokedAt: null,
			revokedBy: null,
			revokeReason: null,
			metadata: null,
			createdBy: null,
			createdAt: null,
			updatedAt: null,
		};
		expect(
			ApiKeySchema.parse({
				...publicKey,
				rateLimit: 100,
				keyHash: "private-hash",
				previousKeyHash: "previous-private-hash",
			}),
		).toEqual(publicKey);
	});
});
