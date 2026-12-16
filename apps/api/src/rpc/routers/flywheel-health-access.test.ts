import { describe, expect, it, vi } from "vite-plus/test";
import {
	TEDI_ACCESS_CASES,
	TEDI_ACCESS_TARGET,
	type TediAccessCaseName,
	type TediAccessOutcome,
	lookupTediAccessTarget,
	lookupTediAccessTargetForOrganization,
	tediAccessContext,
} from "../tedi-access-test-cases";
import { requireFlywheelTediAccess } from "./flywheel-health";

vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediById: lookupTediAccessTarget,
	getTediByIdForOrganization: lookupTediAccessTargetForOrganization,
}));

/**
 * Flywheel health: strictly tenant-bound. The caller must carry an
 * organization (FORBIDDEN otherwise) and no authority crosses the boundary.
 */
const EXPECTED: Record<TediAccessCaseName, TediAccessOutcome> = {
	"same-org user": "allow",
	"cross-org user": "FORBIDDEN",
	"cross-org user with platform-admin role": "FORBIDDEN",
	"cross-org user with platform:admin scope": "FORBIDDEN",
	"cross-org api key with platform:admin": "FORBIDDEN",
	"cross-org api key with wildcard scope": "FORBIDDEN",
	"cross-org api key with tenant scopes": "FORBIDDEN",
	"cross-org m2m with platform:admin": "FORBIDDEN",
	"system service binding": "FORBIDDEN",
	"verified MCP edge identity lookup": "FORBIDDEN",
	"missing sibling tedi": "FORBIDDEN",
	"system organization on a user call": "FORBIDDEN",
	"cross-org service binding": "FORBIDDEN",
	"tenant tedi forwarded by verified MCP binding": "FORBIDDEN",
	"untrusted binding forwarding platform headers": "FORBIDDEN",
	"untrusted binding forwarding operator app headers": "FORBIDDEN",
	"cross-org service binding forwarding a platform tedi": "FORBIDDEN",
	"cross-org service binding from the operator MCP app": "FORBIDDEN",
	"operator MCP app slug on a user call": "FORBIDDEN",
	"self tedi": "allow",
	"self tedi without organization": "FORBIDDEN",
	"self tedi with a cross-org context": "FORBIDDEN",
	"sibling tedi in the same org": "allow",
	"sibling platform tedi in the same org": "allow",
	"cross-org tedi": "FORBIDDEN",
	"user without organization": "FORBIDDEN",
	"platform-admin user without organization": "FORBIDDEN",
	"platform api key without organization": "FORBIDDEN",
	"missing tedi for a same-org user": "FORBIDDEN",
	"missing tedi for a cross-org user": "FORBIDDEN",
	"missing tedi for a user without organization": "FORBIDDEN",
	"missing tedi for a platform api key without organization": "FORBIDDEN",
};

describe("flywheel-health requireTediAccess matrix", () => {
	it.each(TEDI_ACCESS_CASES)("$name", async (row) => {
		const call = requireFlywheelTediAccess(
			tediAccessContext(row.context),
			"tediId" in row ? row.tediId : TEDI_ACCESS_TARGET.id,
		);
		const outcome = EXPECTED[row.name];
		if (outcome === "allow") {
			await expect(call).resolves.toEqual({
				tediId: TEDI_ACCESS_TARGET.id,
				orgId: TEDI_ACCESS_TARGET.organizationId,
				policyPackId: null,
				runtimeOverrides: null,
			});
		} else {
			await expect(call).rejects.toMatchObject({ code: outcome });
		}
	});
});
