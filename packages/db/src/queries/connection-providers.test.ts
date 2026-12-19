import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import {
	connectionProviders,
	type NewConnectionProviderRow,
} from "../schema/connection-providers";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	applyConnectionCredentialTemplate,
	buildConnectionProviderMaps,
	getConnectionProviderByDescopeAppId,
	getConnectionProviderIssuerPin,
	listConnectionProviders,
	pinConnectionProviderIssuer,
} from "./connection-providers";

function setup(sqlite: DatabaseSync) {
	sqlite.exec(schemaDdl(connectionProviders));
	return createDbClient(createD1Facade(sqlite));
}

it("resolves registered app IDs and aliases without treating provider IDs as app IDs", async () => {
	using sqlite = new DatabaseSync(":memory:");
	const db = setup(sqlite);
	const template = {
		name: "Example",
		description: "",
		icon: "",
		category: "development",
		type: "oauth",
		recommendedScope: "tenant",
		supportedScopes: ["tenant"],
		requiredScopes: [],
	} satisfies Omit<NewConnectionProviderRow, "id">;
	await db.insert(connectionProviders).values([
		{
			...template,
			id: "example",
			descopeAppId: "example-app",
			descopeAppAliases: ["example-alias"],
		},
		{ ...template, id: "unregistered" },
	]);

	const { byId, byDescopeAppId } = buildConnectionProviderMaps(
		await listConnectionProviders(db),
	);
	expect(byId.get("unregistered")).toMatchObject({
		descopeAppId: undefined,
		pinnedIssuer: undefined,
	});
	expect(byDescopeAppId.size).toBe(2);
	for (const appId of ["example-app", "example-alias"]) {
		expect(byDescopeAppId.get(appId)?.id).toBe("example");
		expect((await getConnectionProviderByDescopeAppId(db, appId))?.id).toBe(
			"example",
		);
	}
	expect(
		await getConnectionProviderByDescopeAppId(db, "example"),
	).toBeUndefined();

	expect(await getConnectionProviderIssuerPin(db, "unregistered")).toEqual({
		pinnedIssuer: null,
		authorizationResponseIssSupported: null,
	});
	expect(await getConnectionProviderIssuerPin(db, "missing")).toBeUndefined();
});

it("keeps OAuth scope defaults and does not downgrade a persisted issuer pin", async () => {
	using sqlite = new DatabaseSync(":memory:");
	const db = setup(sqlite);
	const pin = {
		id: "example-mcp",
		issuer: "https://auth.example.com",
		name: "Example MCP",
		authorizationResponseIssSupported: true,
	};
	await pinConnectionProviderIssuer(db, {
		...pin,
		authorizationResponseIssSupported: false,
	});
	await pinConnectionProviderIssuer(db, { ...pin, name: "Rediscovered name" });
	await pinConnectionProviderIssuer(db, {
		...pin,
		name: "Rediscovered name",
		authorizationResponseIssSupported: false,
	});

	expect(await getConnectionProviderIssuerPin(db, pin.id)).toEqual({
		pinnedIssuer: pin.issuer,
		authorizationResponseIssSupported: true,
	});
	expect(await listConnectionProviders(db)).toEqual([
		expect.objectContaining({
			id: pin.id,
			name: pin.name,
			type: "oauth",
			recommendedScope: "user",
			supportedScopes: ["tenant", "user"],
			pinnedIssuer: pin.issuer,
			authorizationResponseIssSupported: true,
		}),
	]);
});

describe("applyConnectionCredentialTemplate", () => {
	it("composes a compound token from trimmed fields", () => {
		expect(
			applyConnectionCredentialTemplate("{projectId}:{managementKey}", {
				projectId: "  P123  ",
				managementKey: "K456",
			}),
		).toBe("P123:K456");
	});

	it("throws when a referenced field is missing", () => {
		expect(() => applyConnectionCredentialTemplate("{apiKey}", {})).toThrow(
			"Missing credential field: apiKey",
		);
	});
});
