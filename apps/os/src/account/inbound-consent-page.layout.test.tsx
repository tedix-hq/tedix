import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const descopeMock = vi.hoisted(() => ({
	userEmail: "member@example.test" as string | null,
	roleNames: [] as string[],
	me: vi.fn(),
	selectTenant: vi.fn(),
	myTenants: vi.fn(async (_ids: string[]) => ({
		ok: true,
		data: { tenants: [{ id: "org_tedix", name: "Tedix" }] },
	})),
	logout: vi.fn(),
	refresh: vi.fn(
		async (): Promise<{
			ok: boolean;
			data?: { sessionJwt: string };
		}> => ({ ok: false }),
	),
	otp: {
		signIn: {
			email: vi.fn(
				async (
					_loginId: string,
				): Promise<{ ok: boolean; error?: { errorCode: string } }> => ({
					ok: true,
				}),
			),
		},
		verify: {
			email: vi.fn(
				async (
					_loginId: string,
					_code: string,
				): Promise<{ ok: boolean; data?: { sessionJwt: string } }> => ({
					ok: false,
				}),
			),
		},
	},
	sessionToken: "" as string,
	flowProps: null as Record<string, unknown> | null,
}));

vi.mock("@descope/react-sdk/flows", () => ({
	AuthProvider: ({ children }: { children: React.ReactNode }) => children,
	Descope: (props: Record<string, unknown>) => {
		descopeMock.flowProps = props;
		return <div data-descope-flow />;
	},
	useDescope: () => descopeMock,
	useUser: () => ({
		user: descopeMock.userEmail
			? { email: descopeMock.userEmail, roleNames: descopeMock.roleNames }
			: null,
		isUserLoading: false,
	}),
	useSession: () => ({
		isAuthenticated: Boolean(descopeMock.sessionToken),
		isSessionLoading: false,
		sessionToken: descopeMock.sessionToken,
	}),
}));

const apiMock = vi.hoisted(() => ({
	listMyWorkspaces: vi.fn(),
	stageMultiOrgMcpConsent: vi.fn(),
	getMcpConsentOptions: vi.fn(),
	revokeMultiOrgMcpConsent: vi.fn(),
	consentSessionJwt: null as null | (() => Promise<string>),
}));

vi.mock("@/lib/api", () => ({
	createInboundConsentApi: (getSessionJwt: () => Promise<string>) => {
		apiMock.consentSessionJwt = getSessionJwt;
		return {
			listMyWorkspaces: apiMock.listMyWorkspaces,
			stageMultiOrgMcpConsent: apiMock.stageMultiOrgMcpConsent,
			getMcpConsentOptions: apiMock.getMcpConsentOptions,
		};
	},
}));

/** A Descope session JWT that stays valid for the test. */
function sessionJwt(subject: string, tenant?: string): string {
	const payload = btoa(
		JSON.stringify({
			sub: subject,
			dct: tenant,
			exp: Math.floor(Date.now() / 1000) + 600,
		}),
	).replace(/=+$/, "");
	return `header.${payload}.signature`;
}

import { ConsentRequestSummary } from "./consent-request-summary";
import { INBOUND_CONSENT_AUTHORIZE_INTERACTION } from "./grouped-consent-screen";
import { InboundConsentPage } from "./inbound-consent-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const consentRevision = "00000000-0000-4000-8000-000000000001";
const originalFetch = globalThis.fetch;

function renderConsentPage() {
	root.render(<InboundConsentPage />);
}

async function clickButton(label: string) {
	await act(async () => {
		[...container.querySelectorAll("button")]
			.find((button) => button.textContent === label)
			?.click();
	});
}

beforeEach(() => {
	descopeMock.flowProps = null;
	descopeMock.userEmail = "member@example.test";
	descopeMock.roleNames = [];
	descopeMock.me.mockReset();
	descopeMock.me.mockResolvedValue({
		ok: true,
		data: { email: "member@example.test", roleNames: [] },
	});
	descopeMock.myTenants.mockClear();
	descopeMock.sessionToken = sessionJwt("member");
	descopeMock.refresh.mockReset();
	descopeMock.refresh.mockResolvedValue({ ok: false });
	// The pre-flow refresh finds the browser's Descope session; later refreshes
	// fail unless a test says otherwise.
	descopeMock.refresh.mockResolvedValueOnce({
		ok: true,
		data: { sessionJwt: sessionJwt("member") },
	});
	descopeMock.otp.signIn.email.mockClear();
	descopeMock.otp.verify.email.mockReset();
	descopeMock.otp.verify.email.mockResolvedValue({ ok: false });
	apiMock.consentSessionJwt = null;
	// Consent never depends on a Tedix OS session or its broker endpoints.
	globalThis.fetch = vi.fn(async () =>
		Response.json({ authenticated: false }, { status: 401 }),
	);
	apiMock.listMyWorkspaces.mockReset();
	apiMock.stageMultiOrgMcpConsent.mockReset();
	apiMock.getMcpConsentOptions.mockReset();
	apiMock.getMcpConsentOptions.mockResolvedValue({
		supportedScopes: [
			"mcp:apps.read",
			"mcp:apps.write",
			"mcp:apps.admin",
			"profile",
			"email",
			"platform:admin",
		],
		existingScopes: [],
		selectedTenantIds: [],
	});
	apiMock.revokeMultiOrgMcpConsent.mockReset();
	apiMock.listMyWorkspaces.mockResolvedValue({
		data: [
			{
				org: { descopeTenantId: "org_tedix", provisionComplete: true },
				surfaces: [
					{
						surface: "mcp",
						provisioned: true,
						canonicalUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
					},
				],
			},
		],
		pagination: { limit: 100, offset: 0, total: 1, hasMore: false },
	});
	apiMock.stageMultiOrgMcpConsent.mockResolvedValue({
		revision: consentRevision,
	});
	apiMock.revokeMultiOrgMcpConsent.mockResolvedValue({});
	window.history.replaceState(
		{},
		"",
		"/oauth/consent?tenant=org_tedix&third_party_app_id=TPAclient1&resource=https%3A%2F%2Ftedix-unified.mcp.tedix.dev%2Fmcp",
	);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	window.sessionStorage.clear();
	act(() => root.unmount());
	container.remove();
	window.history.replaceState({}, "", "/");
});

it("shows the unknown-email error when resending a consent sign-in code", async () => {
	descopeMock.refresh.mockReset().mockResolvedValue({ ok: false });
	descopeMock.otp.signIn.email
		.mockResolvedValueOnce({ ok: true })
		.mockResolvedValueOnce({ ok: false, error: { errorCode: "E062108" } })
		.mockResolvedValueOnce({ ok: true });
	await act(async () => renderConsentPage());
	const email = container.querySelector<HTMLInputElement>(
		'input[type="email"]',
	)!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(email, "member@example.test");
		email.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await clickButton("Continue with email");
	expect(container.textContent).toContain("Check your email");

	await clickButton("Resend code");
	expect(container.querySelector('[role="alert"]')?.textContent).toContain(
		"No Tedix account uses this email address",
	);

	await clickButton("Resend code");
	expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("offers a permission check retry without an application ID", async () => {
	const retryRoleCheck = vi.fn();
	await act(async () => {
		root.render(
			<ConsentRequestSummary
				clientId={null}
				clientHost={null}
				userEmail={undefined}
				step="permissions"
				headingRef={null}
				platformRoleUnavailable
				onRetryRoleCheck={retryRoleCheck}
			/>,
		);
	});

	expect(container.textContent).toContain(
		"Your current account permissions could not be verified.",
	);
	await clickButton("Retry permission check");
	expect(retryRoleCheck).toHaveBeenCalledOnce();
});

it("blocks approval when permission choices cannot be verified", async () => {
	apiMock.getMcpConsentOptions.mockRejectedValue(
		new Error("Provider unavailable"),
	);
	await act(async () => renderConsentPage());
	const update = descopeMock.flowProps?.onScreenUpdate as (
		name: string,
		context: Record<string, unknown>,
		next: ReturnType<typeof vi.fn>,
	) => boolean;
	const next = vi.fn();
	await act(async () =>
		update(
			"Consent Screen - Verified App",
			{
				data: { inboundAppApproveScopes: ["mcp:apps.write"] },
			},
			next,
		),
	);
	await clickButton("All");
	await clickButton("Choose organizations");
	expect(container.textContent).toContain(
		"Could not verify permission choices",
	);
	expect(apiMock.stageMultiOrgMcpConsent).not.toHaveBeenCalled();
	expect(next).not.toHaveBeenCalled();
});

it("does not stage consent when the flow has no Descope session", async () => {
	descopeMock.sessionToken = "";
	apiMock.listMyWorkspaces.mockImplementation(async () => {
		await apiMock.consentSessionJwt?.();
		return { data: [], pagination: {} };
	});
	await act(async () => renderConsentPage());
	const onScreenUpdate = descopeMock.flowProps?.onScreenUpdate as (
		screenName: string,
		context: Record<string, unknown>,
		next: ReturnType<typeof vi.fn>,
	) => boolean;
	const next = vi.fn();
	await act(async () => {
		onScreenUpdate(
			"Consent Screen - Verified App",
			{ data: { inboundAppApproveScopes: [{ id: "mcp:apps.read" }] } },
			next,
		);
	});
	await expect(apiMock.consentSessionJwt?.()).rejects.toThrow();
	expect(apiMock.stageMultiOrgMcpConsent).not.toHaveBeenCalled();
	expect(next).not.toHaveBeenCalled();
});

it("narrows a tenant-bound authorization to the selected scopes and hinted organization", async () => {
	window.history.replaceState(
		{},
		"",
		"/oauth/consent?tenant=org_tedix&third_party_app_id=TPAclient1&oidc_resource=https%3A%2F%2Ftedix-unified.mcp.tedix.dev%2Fmcp",
	);
	act(() => renderConsentPage());
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	const update = descopeMock.flowProps?.onScreenUpdate as (
		name: string,
		context: Record<string, unknown>,
		next: ReturnType<typeof vi.fn>,
	) => boolean;
	const next = vi.fn().mockResolvedValue({ ok: true });
	await act(async () => {
		update(
			"Consent Screen - Verified App",
			{
				data: {
					inboundAppApproveScopes: [
						{
							id: "mcp:apps.admin",
							desc: "Administer apps",
						},
						{ id: "mcp:apps.read", desc: "Read apps" },
						{ id: "openid", desc: "Identify you", required: true },
					],
				},
				form: {
					thirdPartyAppApproveScopes: [
						"mcp:apps.admin",
						"mcp:apps.read",
						"openid",
					],
				},
			},
			next,
		);
	});
	// The SDK removes provider query values before the user presses Authorize.
	window.history.replaceState({}, "", "/oauth/consent?tenant=org_tedix");
	expect(container.textContent).toContain("Minimal");
	expect(container.textContent).toContain("1 of 3 selected");
	expect(container.textContent).toContain("Signed in as member@example.test");
	await clickButton("Read only");
	await clickButton("Choose organizations");
	expect(
		container.querySelector('[role="checkbox"]')?.getAttribute("aria-checked"),
	).toBe("true");
	await clickButton("Review access");
	const authorize = [...container.querySelectorAll("button")].find(
		(button) => button.textContent === "Authorize",
	);
	expect(authorize).toBeDefined();
	await act(async () => authorize?.click());
	expect(next).toHaveBeenCalledWith(INBOUND_CONSENT_AUTHORIZE_INTERACTION, {
		thirdPartyAppApproveScopes: ["mcp:apps.read", "openid"],
		"form.tedixSelectedOrganizations": JSON.stringify(["org_tedix"]),
		"form.tedixConsentRevision": consentRevision,
	});
});

it("offers organizations from every workspace page", async () => {
	const workspaces = Array.from({ length: 150 }, (_, index) => ({
		org: { descopeTenantId: `org_${index}`, provisionComplete: true },
		surfaces: [
			{
				surface: "mcp",
				provisioned: true,
				canonicalUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			},
		],
	}));
	apiMock.listMyWorkspaces.mockImplementation(
		async ({ limit, offset }: { limit: number; offset: number }) => ({
			data: workspaces.slice(offset, offset + limit),
			pagination: {
				limit,
				offset,
				total: workspaces.length,
				hasMore: offset + limit < workspaces.length,
			},
		}),
	);
	await act(async () => renderConsentPage());
	const update = descopeMock.flowProps?.onScreenUpdate as (
		name: string,
		context: Record<string, unknown>,
		next: ReturnType<typeof vi.fn>,
	) => boolean;
	await act(async () => {
		update(
			"Consent Screen - Verified App",
			{ data: { inboundAppApproveScopes: [{ id: "mcp:apps.read" }] } },
			vi.fn(),
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	expect(
		new Set(descopeMock.myTenants.mock.calls.flatMap(([ids]) => ids)),
	).toEqual(new Set(workspaces.map(({ org }) => org.descopeTenantId)));
});
