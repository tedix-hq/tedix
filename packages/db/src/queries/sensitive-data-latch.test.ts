import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	clearRunSensitiveDataLatch,
	getRunSensitiveDataLatch,
	isConnectionProviderRestricted,
	latchRunSensitiveData,
} from "./sensitive-data-latch";

const ORG = "org-1";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'org-1', 'org-1'), ('org-2', 'org-2', 'org-2');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1','org-1','Tedi','tedi');
		INSERT INTO skill_entries (id, organization_id, title, content) VALUES ('skill-1','org-1','Example','Example');
		INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status)
			VALUES (1, 'run-1','org-1','skill-1','tedi-1','wf-1','production','running');
		INSERT INTO kernel_runtime_runs (id, organization_id, conversation_id, status, created_at, updated_at)
			VALUES ('home-1','org-1','conv-1','running','now','now');
	`);
	return { db, engine };
}

const latch = (toolId: string) => ({
	version: 1 as const,
	latchedAt: "2026-10-27T10:00:00.000Z",
	source: {
		appSlug: "payroll",
		toolId,
		connectionProviderId: null,
		reason: "tool_declared_sensitive" as const,
	},
});

describe("run sensitive-data latch", () => {
	it.each([
		{ kind: "skill_run" as const, id: "run-1" },
		{ kind: "kernel_run" as const, id: "home-1" },
	])(
		"latches $kind once, keeps it across reads, and clears it",
		async (runRef) => {
			const { db } = await fixture();
			expect(
				await getRunSensitiveDataLatch(db, { organizationId: ORG, runRef }),
			).toEqual({ known: true, active: true, latch: null });

			const first = await latchRunSensitiveData(db, {
				organizationId: ORG,
				runRef,
				latch: latch("list_salaries"),
			});
			expect(first.latch?.source.toolId).toBe("list_salaries");

			// A later read never rewrites the recorded first source.
			const second = await latchRunSensitiveData(db, {
				organizationId: ORG,
				runRef,
				latch: latch("get_contract"),
			});
			expect(second.latch?.source.toolId).toBe("list_salaries");

			// A fresh client (continuation, replay) sees the same row state.
			expect(
				(await getRunSensitiveDataLatch(db, { organizationId: ORG, runRef }))
					.latch?.source.toolId,
			).toBe("list_salaries");

			expect(
				(await clearRunSensitiveDataLatch(db, { organizationId: ORG, runRef }))
					?.source.toolId,
			).toBe("list_salaries");
			expect(
				await getRunSensitiveDataLatch(db, { organizationId: ORG, runRef }),
			).toEqual({ known: true, active: true, latch: null });
			expect(
				await clearRunSensitiveDataLatch(db, { organizationId: ORG, runRef }),
			).toBeNull();
		},
	);

	it("is tenant-bound and reports unknown runs", async () => {
		const { db } = await fixture();
		const runRef = { kind: "skill_run" as const, id: "run-1" };
		expect(
			await latchRunSensitiveData(db, {
				organizationId: "org-2",
				runRef,
				latch: latch("list_salaries"),
			}),
		).toEqual({ known: false, latch: null });
		expect(
			await getRunSensitiveDataLatch(db, { organizationId: ORG, runRef }),
		).toEqual({ known: true, active: true, latch: null });
		expect(
			await getRunSensitiveDataLatch(db, {
				organizationId: ORG,
				runRef: { kind: "kernel_run", id: "missing" },
			}),
		).toEqual({ known: false, latch: null });
	});

	it("treats only a restricted classification as sensitive", async () => {
		const { engine, db } = await fixture();
		await engine.query(
			"INSERT INTO connection_providers (id, default_data_sensitivity, name, description, icon, category, type, recommended_scope, supported_scopes, required_scopes) VALUES ($1, $2, 'HR', 'HR', 'hr', 'business', 'api_key', 'tenant', '[]', '[]')",
			["hr-system", "restricted"],
		);
		await engine.query(
			"INSERT INTO connection_providers (id, default_data_sensitivity, name, description, icon, category, type, recommended_scope, supported_scopes, required_scopes) VALUES ($1, $2, 'CRM', 'CRM', 'crm', 'business', 'api_key', 'tenant', '[]', '[]')",
			["crm", "confidential"],
		);
		await engine.query(
			"INSERT INTO connection_instances (id, owner_user_id, organization_id, provider_id, label, data_sensitivity, token_ids, created_at, updated_at) VALUES ($1, 'user-1', $2, $3, 'main', $4, '[]', 'now', 'now')",
			["inst-1", ORG, "crm", "restricted"],
		);

		expect(
			await isConnectionProviderRestricted(db, {
				organizationId: ORG,
				providerId: "hr-system",
			}),
		).toBe(true);
		expect(
			await isConnectionProviderRestricted(db, {
				organizationId: ORG,
				providerId: "crm",
			}),
		).toBe(true);
		expect(
			await isConnectionProviderRestricted(db, {
				organizationId: "org-2",
				providerId: "crm",
			}),
		).toBe(false);
		expect(
			await isConnectionProviderRestricted(db, {
				organizationId: ORG,
				providerId: "unknown",
			}),
		).toBe(false);
	});
});
