import { createProviderIdentityProfile } from "@tedix/db/queries/tenant-tool-policy/identity-profiles";
import { tenantToolPolicies } from "@tedix/db/schema-pg/tables/mcp";
import { expect, it } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { canonicalDigest } from "../lib/blueprint-digest";
import type { BaseContext } from "../rpc/context";
import { resourceGenerationDigest } from "../rpc/routers/native-rpc-mount";
import { profileGenerations } from "../rpc/routers/profile-mount-identity";
import { runRuleMountPaths } from "./production-reports-rule-paths";

const HASH = "a".repeat(64);
const now = "2026-12-01T00:00:00Z";

it("finds a rule by mount.mountAppIds and sees it stop matching when an app on its path changes", async () => {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example');
		INSERT INTO apps (id, organization_id, name, slug, metadata) VALUES
			('gateway', 'org', 'Gateway', 'gateway', '{"mcpConfig":{"aggregateApps":[{"appId":"source","connectionLabel":"old"}]}}'),
			('source', 'org', 'Source', 'source', '{}'),
			('unused', 'org', 'Unused', 'unused', '{}');
		INSERT INTO app_tools (id, app_id, tool_type_id, tool_id, title) VALUES
			('tool', 'source', 'mcp', 'write', 'Write'), ('probe', 'source', 'mcp', 'whoami', 'Who am I');
	`);
	const context = { db, env: {} } as unknown as BaseContext;
	const path = {
		version: 1 as const,
		organizationId: "org",
		rootAppId: "gateway",
		mountAppIds: ["gateway", "source"],
		sourceAppId: "source",
		effectiveToolDigest: HASH,
	};
	const native = {
		...path,
		sourceToolRowId: "tool",
		sourceToolId: "write",
		mountedToolId: "source__write",
		transport: "rpc" as const,
		endpoint: "example.write",
	};
	const mountDescriptor = {
		kind: "native_rpc",
		mount: native,
		ownerUserId: "owner",
		subject: { scope: "principal", principalId: "p", mcpServerId: "s" },
		reviewSessionId: "session",
		reviewClientRecordId: "client",
	};
	await db.insert(tenantToolPolicies).values({
		id: "rule",
		organizationId: "org",
		appId: "source",
		rootAppId: "gateway",
		mountedToolId: "source__write",
		toolRowId: "tool",
		toolDigest: HASH,
		ruleDigest: HASH,
		mountDescriptor,
		mountDigest: await canonicalDigest(mountDescriptor),
		resourceGenerationDigest: await resourceGenerationDigest(context, native),
		predicate: {},
		effect: {},
		policySet: {},
		createdBy: "owner",
		createdAt: now,
	});

	const external = (sourceToolRowId: string, operation: string) => ({
		...path,
		sourceToolRowId,
		sourceToolId: operation,
		mountedToolId: `source__${operation}`,
		transport: "mcp" as const,
		upstreamOperation: operation,
		endpointDigest: HASH,
		authBindingDigest: HASH,
		acceptsEmptyArguments: true,
		providerId: "provider",
		connectionScope: "tenant" as const,
		requestedScopes: [],
	});
	const reviewed = {
		organizationId: "org",
		mount: external("tool", "write"),
		probeMount: external("probe", "whoami"),
		profile: { version: 1 as const, operation: "whoami", selectors: [["id"]] },
		safetyAttestation: "safe_empty_probe",
	};
	const generations = await profileGenerations(
		context,
		reviewed.mount,
		reviewed.probeMount,
	);
	await createProviderIdentityProfile(db, {
		...reviewed,
		id: "profile",
		resourceGenerationDigest: generations,
		profileDigest: await canonicalDigest({
			...reviewed,
			resourceGenerationDigest: generations,
		}),
		createdBy: "owner",
		createdAt: now,
	});

	const report = async () => {
		const run = await runRuleMountPaths({
			context,
			organizationId: "org",
			deadline: Date.now() + 30_000,
			now: new Date(),
		});
		expect(run.complete).toBe(true);
		return run.rows;
	};
	const matching = {
		rules: 1,
		rulesNotMatching: 0,
		profiles: 1,
		profilesNotMatching: 0,
	};
	expect(await report()).toEqual([
		{ check: "total", ...matching, withoutPath: 0 },
		{ check: "app", app: "gateway", stillLabelled: true, ...matching },
		{ check: "app", app: "source", stillLabelled: false, ...matching },
	]);

	// The clean-up's own kind of write: only the label leaves the gateway.
	await engine.exec(
		`UPDATE apps SET metadata = metadata #- '{mcpConfig,aggregateApps,0,connectionLabel}' WHERE id = 'gateway'`,
	);
	const stopped = { ...matching, rulesNotMatching: 1, profilesNotMatching: 1 };
	expect(await report()).toEqual([
		{ check: "total", ...stopped, withoutPath: 0 },
		{ check: "app", app: "gateway", stillLabelled: false, ...stopped },
		{ check: "app", app: "source", stillLabelled: false, ...stopped },
	]);
});
