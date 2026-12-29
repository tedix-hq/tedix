import { createRouterClient } from "@orpc/server";
import type { ConnectionProviderTemplate } from "@tedix/api-contract/schemas/connection-provider-templates";
import { TEDIX_OUTBOUND_MCP_OAUTH_CLIENT_ID } from "@tedix/auth/oauth-client-registration";
import * as audit from "@tedix/db/queries/audit/write";
import * as providers from "@tedix/db/queries/connection-providers";
import * as visibility from "@tedix/db/queries/visible-connection-providers";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { apiKeyContext, userContext } from "../../test-context";
import { auditOutboundAppRecord } from "./provider-audit";
import * as references from "./provider-references";

const { loadAllApplications } = vi.hoisted(() => ({
	loadAllApplications: vi.fn(),
}));
vi.mock("../../../lib/descope-management", () => ({
	getDescopeManagement: () => ({
		management: { outboundApplication: { loadAllApplications } },
	}),
}));

const { recordProviderRegistration, setProviderAccountMode } =
	await import("./connection-providers-read");

const dcrApp = { id: "dcr-app", name: "Video MCP", useDcr: true };
const staticApp = {
	id: "static-app",
	name: "Search MCP",
	clientId: "static-1",
};
const cimdApp = {
	id: "cimd-app",
	name: "Crawl MCP",
	clientId: TEDIX_OUTBOUND_MCP_OAUTH_CLIENT_ID,
};
const dcrException = {
	justification: "Upstream offers no client ID metadata document support.",
	reviewBy: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10),
};
const organizationId = "org-caller";
const platformContext = apiKeyContext({
	organizationId,
	scopes: ["platform:admin"],
});
const registrationClient = (context = platformContext) =>
	createRouterClient({ record: recordProviderRegistration }, { context });

const cimdInput = { appId: cimdApp.id, provenance: "cimd" } as const;

describe("provider registration and account mode", () => {
	beforeEach(() => {
		loadAllApplications.mockResolvedValue({
			ok: true,
			data: [dcrApp, staticApp, cimdApp],
		});
		vi.spyOn(providers, "listConnectionProviders").mockResolvedValue([]);
		vi.spyOn(audit, "insertAuditEvent").mockResolvedValue("audit-1");
	});
	afterEach(() => vi.restoreAllMocks());

	describe("registration backfill", () => {
		beforeEach(() => {
			vi.spyOn(
				providers,
				"recordConnectionProviderRegistration",
			).mockResolvedValue();
		});

		it.each([
			{ appId: dcrApp.id, provenance: "dcr_managed", dcrException },
			{ appId: staticApp.id, provenance: "dcr_direct", dcrException },
			cimdInput,
		] as const)("records and audits $provenance", async (input) => {
			await registrationClient().record(input);
			expect(
				providers.recordConnectionProviderRegistration,
			).toHaveBeenCalledExactlyOnceWith(
				platformContext.db,
				expect.objectContaining({
					id: input.appId,
					provenance: input.provenance,
					dcrException: input.dcrException
						? expect.objectContaining(input.dcrException)
						: null,
				}),
			);
			expect(audit.insertAuditEvent).toHaveBeenCalledExactlyOnceWith(
				platformContext.db,
				expect.objectContaining({
					organizationId,
					actorType: "api_key",
					action: "connection_provider.registration_recorded",
					resourceId: input.appId,
					metadata: expect.objectContaining({
						provenance: input.provenance,
						dcrExceptionRecorded: Boolean(input.dcrException),
						dcrReviewBy: input.dcrException?.reviewBy ?? null,
					}),
				}),
			);
		});

		it.each([
			[
				"DCR without an exception",
				{ appId: dcrApp.id, provenance: "dcr_managed" },
			],
			[
				"an expired exception",
				{
					appId: dcrApp.id,
					provenance: "dcr_managed",
					dcrException: { ...dcrException, reviewBy: "2020-01-01" },
				},
			],
			[
				"a static client claiming CIMD",
				{ appId: staticApp.id, provenance: "cimd" },
			],
			["a CIMD client with an exception", { ...cimdInput, dcrException }],
			["an unknown app", { appId: "missing", provenance: "cimd" }, "NOT_FOUND"],
		] as const)(
			"refuses %s without writing",
			async (_label, input, code = "BAD_REQUEST") => {
				await expect(registrationClient().record(input)).rejects.toMatchObject({
					code,
				});
				expect(
					providers.recordConnectionProviderRegistration,
				).not.toHaveBeenCalled();
				expect(audit.insertAuditEvent).not.toHaveBeenCalled();
			},
		);

		it.each([
			[
				"an organization admin",
				userContext({
					organizationId,
					userRole: "admin",
					permissions: ["integrations:manage"],
				}),
			],
			[
				"an organization key",
				apiKeyContext({ organizationId, scopes: ["mcp:settings.write"] }),
			],
			[
				"a platform key without organization scope",
				apiKeyContext({ organizationId: null, scopes: ["platform:admin"] }),
			],
		] as const)("refuses %s without writing", async (_label, context) => {
			await expect(
				registrationClient(context).record(cimdInput),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(
				providers.recordConnectionProviderRegistration,
			).not.toHaveBeenCalled();
			expect(audit.insertAuditEvent).not.toHaveBeenCalled();
		});
	});

	it("scopes account-mode writes and audits only a change", async () => {
		vi.spyOn(references, "collectReferencedProviders").mockResolvedValue({
			references: new Map(),
			complete: true,
			personalAccountReferences: new Map(),
			personalOnlyApps: new Map(),
			accountScopes: new Map(),
			ids: new Set(),
			credentialProfiles: new Map(),
			connectionScopes: new Map(),
			toolCapabilities: new Map(),
			toolCapabilitiesComplete: new Map(),
		});
		const settings = vi
			.spyOn(providers, "listConnectionProviderSettings")
			.mockResolvedValue([]);
		vi.spyOn(
			providers,
			"listConnectionProviderOwnershipAppIds",
		).mockResolvedValue([]);
		vi.spyOn(visibility, "readConnectionProviderVisibility").mockResolvedValue(
			(id) => id === staticApp.id,
		);
		const write = vi
			.spyOn(providers, "setConnectionProviderAccountMode")
			.mockResolvedValue();
		const context = userContext({
			organizationId,
			sub: "user-7",
			permissions: ["integrations:manage"],
		});
		const client = createRouterClient(
			{ set: setProviderAccountMode },
			{ context },
		);

		await expect(
			client.set({ appId: cimdApp.id, accountMode: "multiple" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await client.set({ appId: staticApp.id, accountMode: "multiple" });
		expect(audit.insertAuditEvent).not.toHaveBeenCalled();

		await client.set({ appId: staticApp.id, accountMode: "single" });
		expect(settings).toHaveBeenLastCalledWith(context.db, organizationId);
		expect(write).toHaveBeenLastCalledWith(context.db, {
			organizationId,
			providerId: staticApp.id,
			accountMode: "single",
		});
		expect(audit.insertAuditEvent).toHaveBeenCalledExactlyOnceWith(
			context.db,
			expect.objectContaining({
				organizationId,
				actorId: "user-7",
				action: "connection.provider_account_mode_changed",
				resourceId: staticApp.id,
				metadata: expect.objectContaining({
					previousAccountMode: "multiple",
					accountMode: "single",
				}),
			}),
		);
	});
});

describe("DCR exception audit", () => {
	const today = "2026-10-26";
	const template: ConnectionProviderTemplate = {
		id: staticApp.id,
		name: staticApp.name,
		description: "",
		icon: "",
		category: "infrastructure",
		type: "oauth",
		requiredScopes: [],
		supportedScopes: ["tenant", "user"],
		recommendedScope: "user",
		registrationProvenance: "dcr_direct",
	};

	it("flags managed DCR even without recorded provenance", () => {
		const { issues } = auditOutboundAppRecord({
			app: dcrApp,
			referencedByOrg: true,
			today,
		});
		expect(issues).toContainEqual(
			expect.objectContaining({ code: "dcr_exception_missing" }),
		);
	});

	it.each([
		["missing", undefined, ["dcr_exception_missing"]],
		["due today", today, []],
		["overdue", "2026-10-25", ["dcr_exception_review_overdue"]],
	] as const)(
		"reports a %s direct DCR exception",
		(_label, reviewBy, codes) => {
			const { issues, settings } = auditOutboundAppRecord({
				app: staticApp,
				referencedByOrg: true,
				today,
				providerTemplate: {
					...template,
					dcrException: reviewBy
						? {
								...dcrException,
								reviewBy,
								recordedAt: "2026-01-01T00:00:00Z",
								recordedBy: null,
							}
						: undefined,
				},
			});
			expect(settings.dcrReviewBy).toBe(reviewBy ?? null);
			expect(
				issues
					.map(({ code }) => code)
					.filter((code) => code.startsWith("dcr_exception_")),
			).toEqual(codes);
		},
	);
});
