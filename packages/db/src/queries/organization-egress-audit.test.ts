import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it } from "vite-plus/test";
import { updateOrganization } from "./organizations/records";

describe("organization setting and audit atomicity", () => {
	it.each([false, true])(
		"commits both rows or rolls both back when audit fails=%s",
		async (fail) => {
			const { db, engine, close } = await createMigratedPostgres();
			try {
				await engine.exec(
					"INSERT INTO organizations (id, name, slug, metadata) VALUES ('org-1', 'Example', 'example', '{}')",
				);
				if (fail)
					await engine.exec(
						`
 CREATE FUNCTION reject_audit() RETURNS trigger LANGUAGE plpgsql AS $body$
 BEGIN RAISE EXCEPTION 'audit unavailable'; END; $body$;
 CREATE TRIGGER reject_audit BEFORE INSERT ON audit_events
 FOR EACH ROW EXECUTE FUNCTION reject_audit();
 `,
					);

				const change = updateOrganization(
					db,
					"org-1",
					{ metadata: { sensitiveDataEgressApproval: true } },
					{
						organizationId: "org-1",
						actorId: "admin-1",
						actorType: "user",
						action: "organization.sensitive_data_egress_approval_changed",
						resourceType: "organization",
						resourceId: "org-1",
						metadata: { previousValue: false, enabled: true },
					},
				);
				if (fail) await expect(change).rejects.toThrow("audit unavailable");
				else await change;
				const {
					rows: [row],
				} = await engine.query<{
					metadata: { sensitiveDataEgressApproval?: boolean };
				}>("SELECT metadata FROM organizations WHERE id = 'org-1'");
				expect(row?.metadata.sensitiveDataEgressApproval === true).toBe(!fail);
				const {
					rows: [count],
				} = await engine.query<{ n: number }>(
					"SELECT count(*)::int AS n FROM audit_events",
				);
				expect(count?.n).toBe(fail ? 0 : 1);
			} finally {
				await close();
			}
		},
	);
});
