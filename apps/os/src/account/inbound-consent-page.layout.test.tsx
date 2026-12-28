import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { DescopeFlowNext } from "@/shared/descope-byos-contract";
import { ConsentRequestSummary } from "./consent-request-summary";
import { INBOUND_CONSENT_AUTHORIZE_INTERACTION } from "./grouped-consent-screen";
import { InboundConsentPage } from "./inbound-consent-page";

type ScreenUpdate = (
	name: string,
	context: Record<string, unknown>,
	next: DescopeFlowNext,
) => boolean;

const descopeMock = vi.hoisted(() => ({
	me: vi.fn(),
	myTenants: vi.fn(async (ids: string[]) => ({
		ok: true,
		data: { tenants: ids.map((id) => ({ id, name: id })) },
	})),
	refresh: vi.fn(),
	otp: {
		signIn: { email: vi.fn() },
	},
	sessionToken: "",
	onScreenUpdate: null as ScreenUpdate | null,
}));

vi.mock("@descope/react-sdk/flows", () => ({
	AuthProvider: ({ children }: { children: React.ReactNode }) => children,
	Descope: ({ onScreenUpdate }: { onScreenUpdate: ScreenUpdate }) => {
		descopeMock.onScreenUpdate = onScreenUpdate;
		return null;
	},
	useDescope: () => descopeMock,
	useUser: () => ({
		user: { email: "member@example.test" },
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
	supportedScopes: [] as string[],
	selectedTenantIds: [] as string[],
}));

vi.mock("@/lib/api", () => ({
	createInboundConsentApi: (getSessionJwt: () => Promise<string>) => ({
		...apiMock,
		getMcpConsentOptions: async () => {
			await getSessionJwt();
			return {
				supportedScopes: apiMock.supportedScopes,
				existingScopes: [],
				selectedTenantIds: apiMock.selectedTenantIds,
			};
		},
	}),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const consentRevision = "00000000-0000-4000-8000-000000000001";
const resourceUrl = "https://tedix-unified.mcp.tedix.dev/mcp";

async function renderConsentPage() {
	await act(async () => root.render(<InboundConsentPage />));
}

async function showConsentScreen(
	context: Record<string, unknown> = {
		data: { inboundAppApproveScopes: ["mcp:apps.read"] },
	},
) {
	await renderConsentPage();
	const next = vi.fn<DescopeFlowNext>().mockResolvedValue({ ok: true });
	await act(async () => {
		descopeMock.onScreenUpdate!("Consent Screen - Verified App", context, next);
	});
	return next;
}

function button(label: string) {
	const match = [...container.querySelectorAll("button")].find(
		(element) => element.textContent === label,
	);
	if (!match) throw new Error(`No button labeled "${label}"`);
	return match;
}

async function clickButton(label: string) {
	await act(async () => button(label).click());
}

function workspace(tenantId: string) {
	return {
		org: {
			descopeTenantId: tenantId,
			name: tenantId === "org_other" ? "Personal organization" : tenantId,
			provisionComplete: true,
		},
		surfaces: [
			{ surface: "mcp", provisioned: true, canonicalUrl: resourceUrl },
		],
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	apiMock.supportedScopes = ["mcp:apps.read", "mcp:apps.admin"];
	apiMock.selectedTenantIds = [];
	descopeMock.onScreenUpdate = null;
	descopeMock.me.mockResolvedValue({
		ok: true,
		data: { email: "member@example.test", roleNames: [] },
	});
	const payload = btoa(
		JSON.stringify({ sub: "member", exp: Math.floor(Date.now() / 1000) + 600 }),
	).replace(/=+$/, "");
	descopeMock.sessionToken = `header.${payload}.signature`;
	descopeMock.refresh.mockResolvedValue({ ok: false }).mockResolvedValueOnce({
		ok: true,
		data: { sessionJwt: descopeMock.sessionToken },
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ authenticated: false }, { status: 401 })),
	);
	apiMock.listMyWorkspaces.mockResolvedValue({
		data: [],
		pagination: { hasMore: false },
	});
	window.history.replaceState(
		{},
		"",
		`/oauth/consent?tenant=org_tedix&third_party_app_id=TPAclient1&oidc_resource=${encodeURIComponent(resourceUrl)}`,
	);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	vi.unstubAllGlobals();
	window.sessionStorage.clear();
	container.remove();
	window.history.replaceState({}, "", "/");
});

it("shows the unknown-email error when resending a consent sign-in code", async () => {
	descopeMock.refresh.mockReset().mockResolvedValue({ ok: false });
	descopeMock.otp.signIn.email
		.mockResolvedValue({ ok: true })
		.mockResolvedValueOnce({ ok: true })
		.mockResolvedValueOnce({ ok: false, error: { errorCode: "E062108" } });
	await renderConsentPage();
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

	await clickButton("Retry permission check");
	expect(retryRoleCheck).toHaveBeenCalledOnce();
});

it("blocks progress when permission choices cannot be loaded without a Descope session", async () => {
	descopeMock.sessionToken = "";
	const next = await showConsentScreen();
	expect(container.textContent).toContain(
		"Could not verify permission choices",
	);
	expect(button("Choose organizations").disabled).toBe(true);
	expect(apiMock.stageMultiOrgMcpConsent).not.toHaveBeenCalled();
	expect(next).not.toHaveBeenCalled();
});

it("authorizes only the chosen scopes and the hinted organization from a later workspace page", async () => {
	apiMock.supportedScopes.push("platform:admin");
	apiMock.listMyWorkspaces.mockImplementation(async ({ offset }) =>
		offset === 0
			? { data: [workspace("org_other")], pagination: { hasMore: true } }
			: { data: [workspace("org_tedix")], pagination: { hasMore: false } },
	);
	apiMock.stageMultiOrgMcpConsent.mockResolvedValue({
		revision: consentRevision,
	});
	const next = await showConsentScreen({
		data: {
			inboundAppApproveScopes: [
				{ id: "platform:admin", desc: "Platform administration" },
				{ id: "mcp:apps.admin", desc: "Administer apps" },
				{ id: "mcp:apps.read", desc: "Read apps" },
				{ id: "openid", desc: "Identify you", required: true },
			],
		},
		form: {
			thirdPartyAppApproveScopes: [
				"platform:admin",
				"mcp:apps.admin",
				"mcp:apps.read",
				"openid",
			],
		},
	});
	expect(container.textContent).not.toContain("Platform administration");
	// The SDK can remove the client and resource from the URL before approval.
	window.history.replaceState({}, "", "/oauth/consent?tenant=org_tedix");
	await clickButton("Read only");
	await clickButton("Choose organizations");
	expect(
		container.querySelectorAll('[role="checkbox"][aria-checked="true"]'),
	).toHaveLength(1);
	expect(container.textContent).toContain("Personal organization");
	expect(container.textContent).not.toContain("org_other");
	await clickButton("Review access");
	expect(document.activeElement?.textContent).toBe("Review access");
	await clickButton("Authorize");
	expect(apiMock.stageMultiOrgMcpConsent).toHaveBeenCalledWith({
		clientId: "TPAclient1",
		resourceUrl,
		selectedTenantIds: ["org_tedix"],
		approvedScopes: ["mcp:apps.read"],
	});
	expect(next).toHaveBeenCalledWith(INBOUND_CONSENT_AUTHORIZE_INTERACTION, {
		thirdPartyAppApproveScopes: ["mcp:apps.read", "openid"],
		"form.tedixSelectedOrganizations": JSON.stringify(["org_tedix"]),
		"form.tedixConsentRevision": consentRevision,
	});
});

it("asks for an access level first when Minimal could not be approved", async () => {
	apiMock.listMyWorkspaces.mockResolvedValue({
		data: [workspace("org_tedix")],
		pagination: { hasMore: false },
	});
	apiMock.stageMultiOrgMcpConsent.mockResolvedValue({
		revision: consentRevision,
	});
	// Staying signed in is not a permission Tedix can store on its own.
	const next = await showConsentScreen({
		data: { inboundAppApproveScopes: ["mcp:apps.read", "offline_access"] },
	});
	expect(() => button("Minimal")).toThrow();
	expect(() => button("Run tasks")).toThrow();
	expect(() => button("All")).toThrow();
	expect(container.querySelector('[aria-pressed="true"]')).toBeNull();
	expect(container.textContent).toContain("needs more than signing you in");
	expect(button("Choose organizations").disabled).toBe(true);
	await clickButton("Read only");
	await clickButton("Choose organizations");
	await clickButton("Review access");
	await clickButton("Authorize");
	expect(next).toHaveBeenCalledWith(
		INBOUND_CONSENT_AUTHORIZE_INTERACTION,
		expect.objectContaining({
			thirdPartyAppApproveScopes: ["mcp:apps.read", "offline_access"],
		}),
	);
});

it("starts on Minimal when the request includes the profile", async () => {
	apiMock.supportedScopes = ["mcp:apps.read", "profile"];
	await showConsentScreen({
		data: { inboundAppApproveScopes: ["mcp:apps.read", "profile"] },
	});
	expect(button("Minimal").getAttribute("aria-pressed")).toBe("true");
	expect(button("Choose organizations").disabled).toBe(false);
});

it("approves only model access for one organization on the inference resource", async () => {
	apiMock.supportedScopes = ["inference.invoke"];
	// Two earlier choices exceed the limit, so the person has to pick one.
	apiMock.selectedTenantIds = ["org_tedix", "org_other"];
	apiMock.listMyWorkspaces.mockResolvedValue({
		data: [workspace("org_tedix"), workspace("org_other")],
		pagination: { hasMore: false },
	});
	descopeMock.myTenants.mockImplementation(async (ids: string[]) => ({
		ok: true,
		data: { tenants: ids.map((id) => ({ id, name: id })) },
	}));
	apiMock.stageMultiOrgMcpConsent.mockResolvedValue({
		revision: consentRevision,
	});
	const next = await showConsentScreen({
		data: {
			inboundAppApproveScopes: [
				"inference.invoke",
				"offline_access",
				"mcp:apps.read",
			],
		},
	});
	expect(container.textContent).toContain(
		"Use the AI models your organization allows",
	);
	await clickButton("Choose organization");
	expect(button("Review access").disabled).toBe(true);
	const choices = () => [
		...container.querySelectorAll<HTMLElement>('[role="radio"]'),
	];
	expect(choices()).toHaveLength(2);
	for (const choice of choices()) await act(async () => choice.click());
	await clickButton("Review access");
	expect(apiMock.stageMultiOrgMcpConsent).not.toHaveBeenCalled();
	await clickButton("Authorize");
	expect(apiMock.stageMultiOrgMcpConsent).toHaveBeenCalledWith(
		expect.objectContaining({
			selectedTenantIds: ["org_other"],
			approvedScopes: ["inference.invoke"],
		}),
	);
	expect(next).toHaveBeenCalledWith(
		INBOUND_CONSENT_AUTHORIZE_INTERACTION,
		expect.objectContaining({
			thirdPartyAppApproveScopes: ["inference.invoke", "offline_access"],
			"form.tedixSelectedOrganizations": JSON.stringify(["org_other"]),
		}),
	);
});
