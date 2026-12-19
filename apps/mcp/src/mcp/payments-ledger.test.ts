/// <reference types="node" />
import { withCoreStore } from "@tedix/db/core-store/scope";
import { listMcpPaymentReservations } from "@tedix/db/queries/mcp-payments";
import { getMcpPaymentEventByIdForOrg } from "@tedix/db/queries/mcp-payments-events";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import {
	afterAll,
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
let postgres: Awaited<ReturnType<typeof createMigratedPostgres>>;
const env = { CORE_STORE: "postgres", CORE_DATABASE_URL: "" };

function agent(
	organizationId = ORG,
	overrides: Partial<ServerContext> = {},
): ServerContext {
	return {
		env,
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
	return withCoreStore(env, () =>
		recordPaymentEvent({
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
		}),
	);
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
	await withCoreStore(env, () =>
		reservePaymentRequirement({ ...params, requirements }),
	);
}

async function rows(
	table:
		| "mcp_payment_events"
		| "mcp_payment_reservations"
		| "audit_delivery_outbox"
		| "tedi_rationale_records",
) {
	return (await postgres.engine.query(`SELECT * FROM ${table}`)).rows;
}

beforeAll(async () => {
	postgres = await createMigratedPostgres();
	env.CORE_DATABASE_URL = postgres.url;
	await postgres.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-ledger', 'Ledger Demo', 'ledger-demo'), ('org-other', 'Other Demo', 'other-demo');
		INSERT INTO apps (id, organization_id, name, slug) VALUES
			('app-ledger', 'org-ledger', 'Ledger Demo', 'ledger-demo');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-ledger', 'org-ledger', 'Ledger Assistant', 'ledger-assistant');
	`);
});

afterAll(async () => postgres?.close());

beforeEach(async () => {
	await postgres.engine.exec(`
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
		expect(await rows("mcp_payment_events")).toHaveLength(1);
		// Audit precedes the event insert, including duplicate attempts.
		expect(await rows("audit_delivery_outbox")).toHaveLength(2);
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
		expect((await rows("mcp_payment_events")).map((row) => row.id)).toEqual([
			"first",
		]);
		expect((await rows("mcp_payment_reservations"))[0]).toMatchObject({
			status: "reserved",
			settled_event_id: null,
		});
		expect(await rows("audit_delivery_outbox")).toHaveLength(2);
	});

	it("isolates event reads, reservation reads and settlement updates by organization", async () => {
		const { db } = postgres;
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
