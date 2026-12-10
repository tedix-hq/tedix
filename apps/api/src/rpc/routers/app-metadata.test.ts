import { UpdateAppInputSchema } from "@tedix/api-contract/schemas/app";
import { describe, expect, it } from "vite-plus/test";
import { mergeAppMetadataPatch, normalizeAppMetadata } from "./app-metadata";

describe("normalizeAppMetadata", () => {
	it("drops removed custom Descope management endpoint fallbacks", () => {
		const metadata = normalizeAppMetadata({
			mcpConfig: {
				scopeSync: {
					registerPath: "/legacy/create",
					syncPathTemplate: "/legacy/{resourceId}",
					syncMethod: "PATCH",
				},
			},
		});

		expect(metadata.mcpConfig?.scopeSync).toEqual({
			enabled: false,
			strategy: "descope-api",
		});
	});
});

describe("mergeAppMetadataPatch", () => {
	it.each([{ codeMode: true }, { serverName: "Updated" }, {}])(
		"preserves unspecified stored MCP keys through contract parsing and merge: %j",
		(mcpConfig) => {
			const stored = {
				authMode: "hybrid",
				capabilities: ["tools", "resources"],
				enforcePolicies: true,
				connectionScope: "user",
				serverName: "Existing",
			};
			const patch = UpdateAppInputSchema.parse({ metadata: { mcpConfig } });
			expect(
				mergeAppMetadataPatch({ mcpConfig: stored }, patch.metadata).mcpConfig,
			).toEqual({ ...stored, ...mcpConfig });
		},
	);

	it("removes an app-level Connection binding without persisting the null sentinel", () => {
		const merged = mergeAppMetadataPatch(
			{
				mcpConfig: {
					authMode: "authenticated",
					aggregateApps: [{ slug: "tedix-docs" }],
					connectionProviderId: "github",
					connectionScope: "tenant",
					connectionScopes: ["repo"],
					credentialProfile: { helpText: "Connect GitHub" },
				},
			},
			{ mcpConfig: { connectionProviderId: null } },
		);

		expect(merged.mcpConfig).toMatchObject({
			authMode: "authenticated",
			aggregateApps: [{ slug: "tedix-docs" }],
		});
		expect(merged.mcpConfig).not.toHaveProperty("connectionProviderId");
		expect(merged.mcpConfig).not.toHaveProperty("connectionScope");
		expect(merged.mcpConfig).not.toHaveProperty("connectionScopes");
		expect(merged.mcpConfig).not.toHaveProperty("credentialProfile");
	});
});
