import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { auditDeliveryOutbox, auditEvents } from "../schema/audit-events";
import { connectionInstances } from "../schema/connection-instances";
import { organizationMembers } from "../schema/organization-members";
import { organizations } from "../schema/organizations";
import { users } from "../schema/users";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { configureAuditDelivery } from "./audit-delivery-context";
import {
	listMemberAccountSlots,
	listOrganizationAccountAccessFacts,
} from "./connection-account-access";

it("scopes use, account slots, and active account owners to the requested organization", async () => {
	const sqlite = new DatabaseSync(":memory:");
	const logs = new DatabaseSync(":memory:");
	try {
		for (const table of [
			users,
			organizations,
			organizationMembers,
			connectionInstances,
			auditEvents,
			auditDeliveryOutbox,
		])
			sqlite.exec(schemaDdl(table));
		const db = createDbQueryClient(createD1Facade(sqlite));
		await db.insert(organizations).values([
			{ id: "org-a", name: "First org", slug: "first" },
			{ id: "org-b", name: "Second org", slug: "second" },
		]);
		await db.insert(users).values([
			{ id: "owner", email: "owner@example.test" },
			{ id: "former-member", email: "former@example.test" },
		]);
		await db.insert(organizationMembers).values([
			{
				id: "member",
				organizationId: "org-a",
				userId: "owner",
				descopeUserId: "descope-owner",
				email: "owner@example.test",
			},
			{
				id: "deactivated",
				organizationId: "org-a",
				userId: "former-member",
				descopeUserId: "descope-former",
				email: "former@example.test",
				status: "deactivated",
			},
		]);
		await db.insert(connectionInstances).values([
			{
				id: "org-account",
				organizationId: "org-a",
				ownerUserId: "descope-owner",
				providerId: "provider",
				label: "Team",
				tokenIds: ["a"],
				tokenSub: "provider-subject",
				createdAt: "now",
				updatedAt: "now",
			},
			{
				id: "other-account",
				organizationId: "org-b",
				ownerUserId: "descope-owner",
				providerId: "provider",
				label: "Other",
				tokenIds: ["b"],
				tokenSub: "provider-subject",
				createdAt: "now",
				updatedAt: "now",
			},
		]);
		await db.insert(connectionInstances).values(
			["descope-owner", "descope-former"].map((subject) => ({
				id: subject,
				ownerUserId: subject,
				providerId: "provider",
				label: "Personal",
				tokenIds: ["personal-grant"],
				tokenSub: "provider-subject",
				createdAt: "now",
				updatedAt: "now",
			})),
		);
		const resourceId = '["provider",null,"descope-owner"]';
		const baseEvent = {
			action: "connection.account.used",
			resourceType: "connection_account",
			resourceId,
			actorId: "owner",
			actorType: "user",
		};
		const earlier = new Date("2026-01-01T10:00:00Z");
		const latest = new Date("2026-01-01T11:00:00Z");
		await db.insert(auditEvents).values([
			{
				...baseEvent,
				id: "early",
				organizationId: "org-a",
				timestamp: earlier,
			},
			{ ...baseEvent, id: "late", organizationId: "org-a", timestamp: latest },
			{
				...baseEvent,
				id: "foreign",
				organizationId: "org-b",
				timestamp: new Date("2026-01-01T12:00:00Z"),
			},
		]);
		const facts = await listOrganizationAccountAccessFacts(db, "org-a");
		expect(facts.owners.map((owner) => owner.subject)).toEqual([
			"descope-owner",
		]);
		expect(facts.instances.map((account) => account.id)).toEqual([
			"org-account",
		]);
		expect(facts.usage).toEqual([{ resourceId, lastUsedAt: latest }]);
		const personal = await listMemberAccountSlots(db, "org-a", [
			"descope-owner",
			"descope-former",
			"other-account",
		]);
		expect(personal.map(({ id }) => id)).toEqual(["descope-owner"]);

		logs.exec(schemaDdl(auditEvents));
		const logsBinding = createD1Facade(logs);
		const projection = createDbQueryClient(logsBinding);
		configureAuditDelivery(db, { LOGS_DB: logsBinding });
		const projectedAt = new Date("2026-01-01T12:00:00Z");
		await projection.insert(auditEvents).values({
			...baseEvent,
			id: "projected",
			organizationId: "org-a",
			timestamp: projectedAt,
		});
		const pendingAt = new Date("2026-01-01T13:00:00Z");
		await db.insert(auditDeliveryOutbox).values({
			...baseEvent,
			id: "pending",
			organizationId: "org-a",
			timestamp: pendingAt,
		});
		expect(
			(await listOrganizationAccountAccessFacts(db, "org-a")).usage,
		).toEqual([{ resourceId, lastUsedAt: pendingAt }]);
		await db.delete(auditDeliveryOutbox);
		expect(
			(await listOrganizationAccountAccessFacts(db, "org-a")).usage,
		).toEqual([{ resourceId, lastUsedAt: projectedAt }]);
	} finally {
		logs.close();
		sqlite.close();
	}
});
