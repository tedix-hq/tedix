import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { listMcpConsentGrantClientsForTenant } from "./mcp-consent/grants";
import { replaceMcpConsentSelection } from "./mcp-consent/selections";
import {
	listMcpInboundClientAttempts,
	recordMcpInboundClientAttempt,
} from "./mcp-inbound-client-attempts";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'A', 'a'), ('org-b', 'B', 'b')",
	);
	return { db };
}

const base = {
	organizationId: "org-a",
	mcpServerId: "server-1",
	clientId: "https://agent.example/client.json",
	clientName: "Agent",
	stage: "consent" as const,
	mode: "audit" as const,
	listed: false,
	allowed: true,
	at: "2026-10-26T10:00:00.000Z",
	minIntervalSeconds: 300,
};

describe("inbound client attempts", () => {
	it("lists only the asked organization", async () => {
		const { db } = await fixture();
		await recordMcpInboundClientAttempt(db, base);
		await recordMcpInboundClientAttempt(db, {
			...base,
			organizationId: "org-b",
		});
		expect(await listMcpInboundClientAttempts(db, "org-a")).toHaveLength(1);
		expect(await listMcpInboundClientAttempts(db, "org-c")).toEqual([]);
	});
});

describe("Connect grants per tenant", () => {
	it("groups active grants selecting the tenant and ignores other tenants", async () => {
		const { db } = await fixture();
		const grant = {
			mcpServerId: "server-1",
			clientId: "client-1",
			appId: "app-1",
			status: "active" as const,
			approvedScopes: ["mcp:apps.read"],
		};
		await replaceMcpConsentSelection(db, {
			...grant,
			descopeUserId: "user-1",
			revision: "r1",
			selectedTenantIds: ["tenant-a", "tenant-b"],
		});
		await replaceMcpConsentSelection(db, {
			...grant,
			descopeUserId: "user-2",
			revision: "r2",
			selectedTenantIds: ["tenant-a"],
		});
		await replaceMcpConsentSelection(db, {
			...grant,
			descopeUserId: "user-3",
			clientId: "client-2",
			revision: "r3",
			selectedTenantIds: ["tenant-b"],
		});
		// A tenant id that is only a prefix of a selected one never matches.
		await replaceMcpConsentSelection(db, {
			...grant,
			descopeUserId: "user-4",
			clientId: "client-3",
			revision: "r4",
			selectedTenantIds: ["tenant-a-other"],
		});
		const rows = await listMcpConsentGrantClientsForTenant(db, "tenant-a");
		expect(rows).toEqual([
			expect.objectContaining({
				mcpServerId: "server-1",
				clientId: "client-1",
				people: 2,
			}),
		]);
	});
});
