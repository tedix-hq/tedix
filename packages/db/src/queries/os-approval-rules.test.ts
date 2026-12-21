import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	createOsApprovalRule,
	deleteOsApprovalRule,
	getOsApprovalRule,
	listOsApprovalRules,
	setOsApprovalRuleEnabled,
} from "./os-approval-rules";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-1','First','first'),('org-2','Second','second')",
	);
	return db;
}

function rule(overrides: Partial<Parameters<typeof createOsApprovalRule>[1]>) {
	return {
		id: crypto.randomUUID(),
		organizationId: "org-1",
		actionKind: "deploy",
		createdByKind: "user" as const,
		createdById: "user-1",
		createdAt: "2026-08-15T10:00:00.000Z",
		...overrides,
	};
}

describe("os approval rules", () => {
	it("creates with the approve decision and enabled defaults", async () => {
		const db = await fixture();
		const created = await createOsApprovalRule(db, rule({ id: "rule-1" }));
		expect(created).toMatchObject({
			id: "rule-1",
			organizationId: "org-1",
			actionKind: "deploy",
			decision: "approve",
			enabled: true,
			disabledAt: null,
		});
	});

	it("lists only the owning organization's rules, newest first", async () => {
		const db = await fixture();
		await createOsApprovalRule(
			db,
			rule({ id: "old", createdAt: "2026-08-01T00:00:00.000Z" }),
		);
		await createOsApprovalRule(
			db,
			rule({ id: "new", createdAt: "2026-08-14T00:00:00.000Z" }),
		);
		await createOsApprovalRule(
			db,
			rule({ id: "other", organizationId: "org-2" }),
		);

		const listed = await listOsApprovalRules(db, "org-1");
		expect(listed.map((row) => row.id)).toEqual(["new", "old"]);
		expect(await listOsApprovalRules(db, "org-2")).toHaveLength(1);
	});

	it("toggles enabled with disabledAt stamping, org-scoped", async () => {
		const db = await fixture();
		await createOsApprovalRule(db, rule({ id: "rule-1" }));

		// Another organization cannot reach the rule.
		expect(
			await setOsApprovalRuleEnabled(
				db,
				{ organizationId: "org-2", ruleId: "rule-1" },
				false,
			),
		).toBeUndefined();

		const disabled = await setOsApprovalRuleEnabled(
			db,
			{ organizationId: "org-1", ruleId: "rule-1" },
			false,
		);
		expect(disabled?.enabled).toBe(false);
		expect(disabled?.disabledAt).toEqual(expect.any(String));

		const enabled = await setOsApprovalRuleEnabled(
			db,
			{ organizationId: "org-1", ruleId: "rule-1" },
			true,
		);
		expect(enabled?.enabled).toBe(true);
		expect(enabled?.disabledAt).toBeNull();
	});

	it("gets and permanently deletes only inside the owning organization", async () => {
		const db = await fixture();
		await createOsApprovalRule(db, rule({ id: "rule-1", enabled: false }));
		expect(
			await getOsApprovalRule(db, {
				organizationId: "org-2",
				ruleId: "rule-1",
			}),
		).toBeUndefined();
		expect(
			await deleteOsApprovalRule(db, {
				organizationId: "org-2",
				ruleId: "rule-1",
			}),
		).toBe(false);
		expect(
			await deleteOsApprovalRule(db, {
				organizationId: "org-1",
				ruleId: "rule-1",
			}),
		).toBe(true);
		expect(
			await getOsApprovalRule(db, {
				organizationId: "org-1",
				ruleId: "rule-1",
			}),
		).toBeUndefined();
	});
});

it("keeps exact tool and verb scopes apart from kind-only rules", async () => {
	const db = await fixture();
	const { findEnabledOsApprovalRuleByScope } =
		await import("./os-approval-rules");
	await createOsApprovalRule(
		db,
		rule({ id: "broad", actionKind: "connector.write" }),
	);
	const scoped = await createOsApprovalRule(
		db,
		rule({
			id: "scoped",
			actionKind: "connector.write",
			toolSlug: "notes.update_note",
			verb: "update",
		}),
	);
	expect(scoped).toMatchObject({
		toolSlug: "notes.update_note",
		verb: "update",
	});
	expect(
		(
			await findEnabledOsApprovalRuleByScope(db, "org-1", {
				actionKind: "connector.write",
			})
		)?.id,
	).toBe("broad");
	expect(
		(
			await findEnabledOsApprovalRuleByScope(db, "org-1", {
				actionKind: "connector.write",
				toolSlug: "notes.update_note",
				verb: "update",
			})
		)?.id,
	).toBe("scoped");
	expect(
		await findEnabledOsApprovalRuleByScope(db, "org-2", {
			actionKind: "connector.write",
			toolSlug: "notes.update_note",
			verb: "update",
		}),
	).toBeUndefined();
});
