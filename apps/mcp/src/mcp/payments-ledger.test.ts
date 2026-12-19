/// <reference types="node" />
import { createDbClient } from "@tedix/db/client";
import { listMcpPaymentReservations } from "@tedix/db/queries/mcp-payments";
import { getMcpPaymentEventByIdForOrg } from "@tedix/db/queries/mcp-payments-events";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	recordPaymentEvent,
	reservePaymentRequirement,
} from "./payments-ledger";
import { type TedixToolPaymentPolicy } from "./payments-policy";
import { buildPaymentRequirements } from "./payments-requirements";
import type { AppTool, ServerContext } from "./server-context";

const NOW = "2026-10-22T12:00:00.000Z";
const ORG = "org-ledger";
const OTHER_ORG = "org-other";
const tool = { id: "tool-row", toolId: "read_report" } as AppTool;
const policy: TedixToolPaymentPolicy = {
	enabled: true,
	amount: "0.40",
	network: "solana:devnet",
	recipient: "fictional-recipient",
};
const sqlite = createMigratedSqlite();
const d1 = createD1Facade(sqlite, { maxBoundParams: 100 });
const db = createDbClient(d1);

function agent(
	organizationId = ORG,
	overrides: Partial<ServerContext> = {},
): ServerContext {
	return {
		env: { DB: d1 },
		appId: "app-ledger",
		appSlug: "ledger-demo",
		app: { organizationId },
		traceId: "trace-ledger",
		callerIdentity: { userId: "user-ledger", authType: "oauth" },
		...overrides,
	} as unknown as ServerContext;
}

function event(
	overrides: Partial<Parameters<typeof recordPaymentEvent>[0]> = {},
) {
	return recordPaymentEvent({
		agent: agent(),
		tool,
		policy,
		args: { report: "fictional" },
		requirementId: "req-ledger",
		eventId: "event-ledger",
		eventType: "payment_settled",
		status: "settled",
		settled: true,
		...overrides,
	});
}

async function reserve(
	overrides: Partial<Parameters<typeof reservePaymentRequirement>[0]> = {},
) {
	const params = {
		agent: agent(),
		tool,
		policy,
		requirementId: "req-ledger",
		paymentRequestId: "request-ledger",
		...overrides,
	};
	const requirements =
		overrides.requirements ?? (await buildPaymentRequirements(params));
	await reservePaymentRequirement({ ...params, requirements });
}

function rows(
	table:
		| "mcp_payment_events"
		| "mcp_payment_reservations"
		| "audit_delivery_outbox"
		| "tedi_rationale_records",
) {
	return sqlite.prepare(`SELECT * FROM ${table}`).all();
}

beforeAll(() => {
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-ledger', 'Ledger Demo', 'ledger-demo'), ('org-other', 'Other Demo', 'other-demo');
		INSERT INTO apps (id, organization_id, name, slug) VALUES
			('app-ledger', 'org-ledger', 'Ledger Demo', 'ledger-demo');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-ledger', 'org-ledger', 'Ledger Assistant', 'ledger-assistant');
	`);
});

beforeEach(() => {
	sqlite.exec(`
		DELETE FROM mcp_payment_reservations;
		DELETE FROM mcp_payment_events;
		DELETE FROM audit_events;
		DELETE FROM audit_delivery_outbox;
		DELETE FROM tedi_rationale_records;
	`);
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("recordPaymentEvent", () => {
	it("does not duplicate an event id on redelivery", async () => {
		await event();
		expect(await event()).toEqual({
			eventId: "event-ledger",
			guardRejected: false,
			guardError: false,
			recorded: false,
		});
		expect(rows("mcp_payment_events")).toHaveLength(1);
		// Audit precedes the event insert, including duplicate attempts.
		expect(rows("audit_delivery_outbox")).toHaveLength(2);
	});

	it("guards settlement atomically and leaves rejected reservations pending", async () => {
		const budgetGuard = { maxAmount: "0.50", since: "2000-01-01 00:00:00" };
		await reserve();
		expect(
			await event({
				eventId: "first",
				requirementId: "first-req",
				budgetGuard,
			}),
		).toMatchObject({
			recorded: true,
			guardRejected: false,
			guardError: false,
		});
		expect(await event({ budgetGuard })).toEqual({
			eventId: "event-ledger",
			guardRejected: true,
			guardError: false,
			recorded: false,
		});
		expect(rows("mcp_payment_events").map((row) => row.id)).toEqual(["first"]);
		expect(rows("mcp_payment_reservations")[0]).toMatchObject({
			status: "reserved",
			settled_event_id: null,
		});
		expect(rows("audit_delivery_outbox")).toHaveLength(2);
	});

	it("isolates event reads, reservation reads and settlement updates by organization", async () => {
		await reserve();
		await event({ agent: agent(OTHER_ORG) });
		expect(
			await getMcpPaymentEventByIdForOrg(db, {
				id: "event-ledger",
				organizationId: ORG,
			}),
		).toBeNull();
		expect(
			await getMcpPaymentEventByIdForOrg(db, {
				id: "event-ledger",
				organizationId: OTHER_ORG,
			}),
		).toMatchObject({ organizationId: OTHER_ORG });
		expect(
			await listMcpPaymentReservations(db, {
				organizationId: OTHER_ORG,
				limit: 10,
			}),
		).toEqual([]);
		expect(
			await listMcpPaymentReservations(db, { organizationId: ORG, limit: 10 }),
		).toEqual([
			expect.objectContaining({ status: "reserved", settledEventId: null }),
		]);
	});
});
