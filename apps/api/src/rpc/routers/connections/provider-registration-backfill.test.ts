import { createRouterClient } from "@orpc/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import * as audit from "@tedix/db/queries/audit";
import * as providers from "@tedix/db/queries/connection-providers";
import { TEDIX_OUTBOUND_MCP_OAUTH_CLIENT_ID } from "@tedix/auth/oauth-client-registration";
import { apiKeyContext, userContext } from "../../test-context";
import { auditOutboundAppRecord } from "./provider-discovery";
import * as references from "./provider-references";

const mocks = vi.hoisted(() => ({ loadAllApplications: vi.fn() }));
vi.mock("../../../lib/descope-management", () => ({
	getDescopeManagement: () => ({
		management: {
			outboundApplication: {
				loadAllApplications: mocks.loadAllApplications,
			},
		},
	}),
}));

const { recordProviderRegistration, setProviderAccountMode } =
	await import("./connection-providers-read");

const reviewBy = new Date(Date.now() + 90 * 86_400_000)
	.toISOString()
	.slice(0, 10);
const dcrException = {
	justification: "Upstream offers no client ID metadata document support.",
	reviewBy,
};
const apps = [
	{
		id: "dcr-app",
		name: "Video MCP",
		useDcr: true,
		authorizationUrl: "https://a.example/authorize",
	},
	{
		id: "static-app",
		name: "Search MCP",
		clientId: "static-1",
		authorizationUrl: "https://b.example/authorize",
	},
	{
		id: "cimd-app",
		name: "Crawl MCP",
		clientId: TEDIX_OUTBOUND_MCP_OAUTH_CLIENT_ID,
		authorizationUrl: "https://c.example/authorize",
	},
];

const operator = () =>
	createRouterClient(
		{ record: recordProviderRegistration },
		{ context: apiKeyContext({ scopes: ["platform:admin"] }) },
	);

let record: ReturnType<typeof vi.spyOn>;
let auditEvent: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	auditEvent = vi.spyOn(audit, "insertAuditEvent").mockResolvedValue("audit-1");
	mocks.loadAllApplications.mockResolvedValue({ ok: true, data: apps });
	vi.spyOn(providers, "listConnectionProviders").mockResolvedValue([]);
	record = vi
		.spyOn(providers, "recordConnectionProviderRegistration")
		.mockResolvedValue();
});
afterEach(() => vi.restoreAllMocks());

describe("recording registration provenance for existing providers", () => {
	it("records a DCR provider with a fresh exception", async () => {
		await expect(
			operator().record({
				appId: "dcr-app",
				provenance: "dcr_managed",
				dcrException,
			}),
		).resolves.toEqual({
			appId: "dcr-app",
			providerId: "dcr-app",
			provenance: "dcr_managed",
			dcrReviewBy: reviewBy,
		});
		expect(record).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				id: "dcr-app",
				provenance: "dcr_managed",
				dcrException: expect.objectContaining({ reviewBy }),
			}),
		);
		expect(auditEvent).toHaveBeenCalledTimes(1);
		expect(auditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				actorType: "api_key",
				action: "connection_provider.registration_recorded",
				resourceId: "dcr-app",
				metadata: expect.objectContaining({
					provenance: "dcr_managed",
					dcrExceptionRecorded: true,
					dcrReviewBy: reviewBy,
				}),
			}),
		);
	});

	it("audits a non-DCR provenance without an exception", async () => {
		await operator().record({ appId: "cimd-app", provenance: "cimd" });
		expect(auditEvent).toHaveBeenCalledTimes(1);
		expect(auditEvent.mock.calls[0]?.[1]).toMatchObject({
			resourceId: "cimd-app",
			metadata: {
				provenance: "cimd",
				dcrExceptionRecorded: false,
				dcrReviewBy: null,
			},
		});
	});

	it.each([
		[
			"a DCR provenance without an exception",
			{ appId: "dcr-app", provenance: "dcr_managed" },
		],
		[
			"a past review date",
			{
				appId: "dcr-app",
				provenance: "dcr_managed",
				dcrException: { ...dcrException, reviewBy: "2020-01-01" },
			},
		],
		[
			"a provenance the Descope app contradicts",
			{ appId: "dcr-app", provenance: "pre_registered" },
		],
		[
			"claiming CIMD for a static client",
			{ appId: "static-app", provenance: "cimd" },
		],
		[
			"an exception on a non-DCR provenance",
			{ appId: "cimd-app", provenance: "cimd", dcrException },
		],
		["an unknown app", { appId: "missing", provenance: "cimd" }],
	] as const)("refuses %s", async (_label, input) => {
		await expect(operator().record(input as never)).rejects.toBeDefined();
		expect(record).not.toHaveBeenCalled();
		expect(auditEvent).not.toHaveBeenCalled();
	});

	it("accepts a static client as direct DCR only with an exception", async () => {
		await operator().record({
			appId: "static-app",
			provenance: "dcr_direct",
			dcrException,
		});
		expect(record).toHaveBeenCalledTimes(1);
	});

	it("refuses anyone without platform authority", async () => {
		const client = createRouterClient(
			{ record: recordProviderRegistration },
			{
				context: userContext({
					userRole: "admin",
					permissions: ["integrations:manage", "settings:manage"],
				}),
			},
		);
		await expect(
			client.record({ appId: "cimd-app", provenance: "cimd" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(record).not.toHaveBeenCalled();
	});
});

describe("changing a provider's account mode", () => {
	it("records one audit event with the actor and both modes", async () => {
		vi.spyOn(references, "collectReferencedProviders").mockResolvedValue({
			ids: new Set(),
			credentialProfiles: new Map(),
		} as never);
		vi.spyOn(providers, "listConnectionProviderSettings").mockResolvedValue([]);
		vi.spyOn(
			providers,
			"listConnectionProviderOwnershipAppIds",
		).mockResolvedValue([]);
		const write = vi
			.spyOn(providers, "setConnectionProviderAccountMode")
			.mockResolvedValue();
		const insert = vi.spyOn(audit, "insertAuditEvent").mockResolvedValue("a");
		const client = createRouterClient(
			{ set: setProviderAccountMode },
			{
				context: userContext({
					sub: "user-7",
					permissions: ["integrations:manage"],
				}),
			},
		);

		await client.set({ appId: "static-app", accountMode: "single" });
		expect(write).toHaveBeenCalledTimes(1);
		expect(insert).toHaveBeenCalledTimes(1);
		expect(insert).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				actorId: "user-7",
				action: "connection.provider_account_mode_changed",
				resourceId: "static-app",
				metadata: expect.objectContaining({
					providerId: "static-app",
					previousAccountMode: "multiple",
					accountMode: "single",
				}),
			}),
		);

		insert.mockClear();
		await client.set({ appId: "static-app", accountMode: "multiple" });
		expect(insert).not.toHaveBeenCalled();
	});
});

describe("DCR exception audit", () => {
	const dcrApp = { id: "dcr-app", name: "Video MCP", useDcr: true };
	const template = (exception?: { reviewBy: string }) =>
		({
			id: "dcr-app",
			name: "Video MCP",
			description: "",
			icon: "",
			category: "infrastructure",
			type: "oauth",
			requiredScopes: [],
			supportedScopes: ["tenant", "user"],
			recommendedScope: "user",
			registrationProvenance: "dcr_managed",
			...(exception
				? {
						dcrException: {
							justification: dcrException.justification,
							reviewBy: exception.reviewBy,
							recordedAt: "2026-01-01T00:00:00.000Z",
							recordedBy: null,
						},
					}
				: {}),
		}) as const;
	const codes = (result: ReturnType<typeof auditOutboundAppRecord>) =>
		result.issues.map((issue) => issue.code);

	it("warns when a DCR provider has no exception", () => {
		const result = auditOutboundAppRecord({
			app: dcrApp,
			referencedByOrg: true,
			today: "2026-10-26",
		});
		expect(codes(result)).toContain("dcr_exception_missing");
		expect(result.settings.dcrReviewBy).toBeNull();
	});

	it("reports the review date and warns only once it has passed", () => {
		const current = auditOutboundAppRecord({
			app: dcrApp,
			referencedByOrg: true,
			providerTemplate: template({ reviewBy: "2026-10-26" }) as never,
			today: "2026-10-26",
		});
		expect(current.settings).toMatchObject({
			registrationProvenance: "dcr_managed",
			dcrReviewBy: "2026-10-26",
		});
		expect(codes(current)).not.toContain("dcr_exception_review_overdue");
		const overdue = auditOutboundAppRecord({
			app: dcrApp,
			referencedByOrg: true,
			providerTemplate: template({ reviewBy: "2026-10-25" }) as never,
			today: "2026-10-26",
		});
		expect(codes(overdue)).toContain("dcr_exception_review_overdue");
		expect(codes(overdue)).not.toContain("dcr_exception_missing");
	});

	it("flags a static client recorded as direct DCR", () => {
		const result = auditOutboundAppRecord({
			app: { id: "static-app", name: "Search MCP", clientId: "static-1" },
			referencedByOrg: true,
			providerTemplate: {
				...template(),
				registrationProvenance: "dcr_direct",
			} as never,
			today: "2026-10-26",
		});
		expect(codes(result)).toContain("dcr_exception_missing");
	});
});
