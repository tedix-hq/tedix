import { DatabaseSync } from "node:sqlite";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { searchAuditEvents } from "@tedix/db/queries/audit";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { tediApprovalRequests } from "@tedix/db/schema/approvals";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	type ApprovalEscalationEnv,
	notifyApprovalEscalation,
} from "./approval-escalation-notify";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const APPROVAL_ID = "approval-1";
const MIRROR_ID = "home:main:child-1:approval-1";
const ESCALATED_AT = "2026-08-16T08:02:00.000Z";

/**
 * DDL for the tables under test comes from the real Drizzle objects, so a schema
 * change reaches this test for free. `organizations`/`tedis` exist only as FK
 * targets (node:sqlite enforces foreign keys) — the notifier never reads them.
 */
const FK_PARENT_DDL = `
CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL);
CREATE TABLE tedis (id TEXT PRIMARY KEY NOT NULL);
INSERT INTO organizations (id) VALUES ('${ORG}'), ('${OTHER_ORG}');
INSERT INTO tedis (id) VALUES ('tedi-1');
`;

function fixture(): { db: DbClient; sqlite: DatabaseSync } {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(FK_PARENT_DDL);
	sqlite.exec(
		schemaDdl(tediApprovalRequests, organizationMembers, auditEvents),
	);
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

async function seedApproval(
	db: DbClient,
	opts: {
		status?: "pending" | "approved";
	} = {},
): Promise<void> {
	await db.insert(tediApprovalRequests).values({
		id: APPROVAL_ID,
		tediId: "tedi-1",
		orgId: ORG,
		actionType: "home.tool_write",
		description: "Approve Kernel write: create_invoice on globex-tedix",
		payload: {} as never,
		status: opts.status ?? "pending",
		createdAt: "2026-08-16T08:00:00.000Z",
		expiresAt: "2026-08-17T08:00:00.000Z",
	});
}

async function seedMember(
	db: DbClient,
	opts: {
		id: string;
		descopeUserId: string;
		email: string;
		role: "owner" | "admin" | "member";
		organizationId?: string;
	},
): Promise<void> {
	await db.insert(organizationMembers).values({
		id: opts.id,
		organizationId: opts.organizationId ?? ORG,
		descopeUserId: opts.descopeUserId,
		email: opts.email,
		role: opts.role,
		status: "active",
	});
}

function escalation() {
	return {
		organizationId: ORG,
		escalated: [{ id: MIRROR_ID, approvalRequestId: APPROVAL_ID }],
		escalatedAt: ESCALATED_AT,
	};
}

function emailEnv(
	send = vi.fn().mockResolvedValue({ messageId: "m1" }),
): ApprovalEscalationEnv & { EMAIL: SendEmail } {
	return { EMAIL: { send } as unknown as SendEmail };
}

async function auditRows(db: DbClient, organizationId = ORG) {
	const { data } = await searchAuditEvents(db, {
		organizationId,
		action: "approval.escalated",
	});
	return data;
}

function only<T>(values: T[]): T {
	expect(values).toHaveLength(1);
	const value = values[0];
	if (value === undefined) throw new Error("expected exactly one value");
	return value;
}

/** The message the `EMAIL` binding actually received (Cloudflare address shape). */
function sentMessage(env: { EMAIL: SendEmail }): {
	to: unknown;
	subject: string;
	text: string;
} {
	const call = (env.EMAIL.send as ReturnType<typeof vi.fn>).mock.calls[0];
	if (!call) throw new Error("EMAIL.send was never called");
	return call[0] as { to: unknown; subject: string; text: string };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("notifyApprovalEscalation", () => {
	it("pages the org's active owners and records the delivered channel", async () => {
		const { db } = fixture();
		await seedApproval(db);
		await seedMember(db, {
			id: "m-owner",
			descopeUserId: "U-owner",
			email: "owner@example.com",
			role: "owner",
		});
		await seedMember(db, {
			id: "m-member",
			descopeUserId: "U-member",
			email: "member@example.com",
			role: "member",
		});
		const env = emailEnv();

		const outcome = only(await notifyApprovalEscalation(env, db, escalation()));

		expect(outcome).toMatchObject({
			approvalRequestId: APPROVAL_ID,
			skipped: false,
			delivered: true,
			channels: ["email"],
			recipientSource: "owners",
			recipientCount: 1,
		});
		expect(env.EMAIL.send).toHaveBeenCalledTimes(1);
		const sent = sentMessage(env);
		expect(sent.to).toEqual(["owner@example.com"]);
		expect(sent.subject).toContain("create_invoice");
		expect(sent.text).toContain(APPROVAL_ID);

		const rows = await auditRows(db);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.resourceId).toBe(APPROVAL_ID);
		expect(rows[0]?.metadata?.notification).toMatchObject({
			delivered: true,
			channels: ["email"],
			recipientSource: "owners",
			recipientCount: 1,
			webhookConfigured: false,
		});
	});

	it("does not page when the approval resolved before the send", async () => {
		const { db } = fixture();
		await seedApproval(db, { status: "approved" });
		await seedMember(db, {
			id: "m-owner",
			descopeUserId: "U-owner",
			email: "owner@example.com",
			role: "owner",
		});
		const env = emailEnv();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const outcome = only(await notifyApprovalEscalation(env, db, escalation()));

		expect(outcome).toMatchObject({ skipped: true, delivered: false });
		expect(env.EMAIL.send).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
		expect(await auditRows(db)).toHaveLength(0);
	});

	it("skips a mirror whose approval belongs to another organization", async () => {
		const { db } = fixture();
		await seedApproval(db);
		await seedMember(db, {
			id: "m-other-owner",
			descopeUserId: "U-other-owner",
			email: "other-owner@example.com",
			role: "owner",
			organizationId: OTHER_ORG,
		});
		const env = emailEnv();

		const outcome = only(
			await notifyApprovalEscalation(env, db, {
				...escalation(),
				organizationId: OTHER_ORG,
			}),
		);

		expect(outcome).toMatchObject({ skipped: true, delivered: false });
		expect(env.EMAIL.send).not.toHaveBeenCalled();
		expect(await auditRows(db, OTHER_ORG)).toHaveLength(0);
	});

	it("records one evidence row even if the notifier is re-driven", async () => {
		const { db } = fixture();
		await seedApproval(db);
		await seedMember(db, {
			id: "m-owner",
			descopeUserId: "U-owner",
			email: "owner@example.com",
			role: "owner",
		});
		const env = emailEnv();

		await notifyApprovalEscalation(env, db, escalation());
		await notifyApprovalEscalation(env, db, escalation());

		expect(await auditRows(db)).toHaveLength(1);
	});
});
