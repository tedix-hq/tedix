import { coreTable } from "../core-store/client";
import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { connectionProviders } from "../schema/connection-providers";
import {
	pinConnectionProviderIssuer,
	recordConnectionProviderRegistration,
} from "./connection-providers";

const exception = {
	justification: "Upstream offers no client ID metadata document support.",
	reviewBy: "2027-01-31",
	recordedAt: "2026-10-26T12:00:00.000Z",
	recordedBy: "U_example",
};

async function setup() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	return db;
}

async function read(db: Awaited<ReturnType<typeof setup>>, id: string) {
	const table = coreTable(db, connectionProviders);
	const [row] = await db
		.select({
			name: table.name,
			registrationProvenance: table.registrationProvenance,
			dcrException: table.dcrException,
		})
		.from(table)
		.where(eq(table.id, id));
	return row;
}

describe("recordConnectionProviderRegistration", () => {
	it("records a DCR exception, then clears it when the provider moves to CIMD", async () => {
		const db = await setup();
		await recordConnectionProviderRegistration(db, {
			id: "example-mcp",
			name: "Example MCP",
			provenance: "dcr_direct",
			dcrException: exception,
		});
		expect(await read(db, "example-mcp")).toEqual({
			name: "Example MCP",
			registrationProvenance: "dcr_direct",
			dcrException: exception,
		});
		await recordConnectionProviderRegistration(db, {
			id: "example-mcp",
			name: "Renamed",
			provenance: "cimd",
			dcrException: null,
		});
		expect(await read(db, "example-mcp")).toEqual({
			name: "Example MCP",
			registrationProvenance: "cimd",
			dcrException: null,
		});
	});

	it("refuses a DCR record without an exception and an exception without DCR", async () => {
		const db = await setup();
		await expect(
			recordConnectionProviderRegistration(db, {
				id: "example-mcp",
				name: "Example MCP",
				provenance: "dcr_managed",
				dcrException: null,
			}),
		).rejects.toThrow(/exception/);
		await expect(
			recordConnectionProviderRegistration(db, {
				id: "example-mcp",
				name: "Example MCP",
				provenance: "pre_registered",
				dcrException: exception,
			}),
		).rejects.toThrow(/exception/);
		expect(await read(db, "example-mcp")).toBeUndefined();
	});

	it("pins an issuer without RFC 9207 support, then records DCR, on Postgres", async () => {
		const fixture = await createMigratedPostgres();
		try {
			const pin = {
				id: "example-mcp",
				issuer: "https://auth.example.com",
				authorizationResponseIssSupported: false,
				name: "Example MCP",
			};
			await pinConnectionProviderIssuer(fixture.db, pin);
			await pinConnectionProviderIssuer(fixture.db, pin);
			await recordConnectionProviderRegistration(fixture.db, {
				id: "example-mcp",
				name: "Example MCP",
				provenance: "dcr_managed",
				dcrException: exception,
			});
			const {
				rows: [row],
			} = await fixture.engine.query<Record<string, unknown>>(
				"SELECT authorization_response_iss_supported, registration_provenance, dcr_exception FROM connection_providers WHERE id = 'example-mcp'",
			);
			expect(row).toEqual({
				authorization_response_iss_supported: false,
				registration_provenance: "dcr_managed",
				dcr_exception: exception,
			});
		} finally {
			await fixture.close();
		}
	});
});
