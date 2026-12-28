import { createRouterClient } from "@orpc/server";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { describe, expect, it, vi } from "vite-plus/test";
import * as runtimeTools from "../../lib/app-gating-runtime-tools";
import { bindTestContexts } from "../test-context";
import { appGatingContractRouter } from "./app-gating";

const ORGANIZATION_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";

const { userContext, apiKeyContext } = bindTestContexts({
	organizationId: ORGANIZATION_ID,
	url: "https://api.tedix.test/rpc/app-gating",
});

it("returns runtime tools only for a tedi in the caller's organization", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	const tools = [
		{
			name: "read",
			description: "Read a file",
			inputSchema: {},
			available: true,
		},
	];
	const getRuntimeTools = vi
		.spyOn(runtimeTools, "getRuntimeTools")
		.mockResolvedValue(tools);
	try {
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES
				('${ORGANIZATION_ID}', 'Local organization', 'local'),
				('other-org', 'Foreign organization', 'foreign');
			INSERT INTO tedis (id, organization_id, name, slug, descope_user_id) VALUES
				('local', '${ORGANIZATION_ID}', 'Local', 'local', 'descope-local'),
				('foreign', 'other-org', 'Foreign', 'foreign', 'descope-foreign');
		`);
		const client = createRouterClient(appGatingContractRouter, {
			context: userContext({ permissions: ["apps:read"], db }),
		});
		for (const tediId of ["unknown", "foreign"]) {
			await expect(client.runtimeTools({ tediId })).rejects.toMatchObject({
				code: "NOT_FOUND",
				message: "Tedi not found",
			});
		}
		expect(getRuntimeTools).not.toHaveBeenCalled();
		await expect(client.runtimeTools({ tediId: "local" })).resolves.toEqual(
			tools,
		);
		expect(getRuntimeTools).toHaveBeenCalledWith(
			db,
			"local",
			ORGANIZATION_ID,
			expect.any(Object),
			"descope-local",
		);
	} finally {
		getRuntimeTools.mockRestore();
		await close();
	}
});

describe("app-gating authorization-plane composition", () => {
	it("requires apps:read permission for human reads", async () => {
		const client = createRouterClient(appGatingContractRouter, {
			context: userContext({ permissions: [] }),
		});

		await expect(client.installedEligibility({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("requires apps:read scope for machine reads", async () => {
		const client = createRouterClient(appGatingContractRouter, {
			context: apiKeyContext({ scopes: [] }),
		});

		await expect(client.installedEligibility({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});
