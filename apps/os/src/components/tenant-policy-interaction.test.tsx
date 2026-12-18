import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { matchesTenantPolicyPredicate } from "@tedix/api-contract/utils/tenant-policy-predicate";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const h = vi.hoisted(() => ({
	prepareRule: vi.fn(),
	probeAccount: vi.fn(),
	prepareHybrid: vi.fn(),
	saveRule: vi.fn(),
	revokeRule: vi.fn(),
	prepareProfile: vi.fn(),
	saveProfile: vi.fn(),
	revokeProfile: vi.fn(),
	descriptor: {
		kind: "profile",
		actorUserId: "owner",
		profileId: "old-profile",
		profileDigest: "a".repeat(64),
		accountRevisionDigest: "b".repeat(64),
		mount: {
			version: 1,
			organizationId: "org",
			rootAppId: "root",
			mountAppIds: ["root"],
			sourceAppId: "root",
			sourceToolRowId: "row",
			sourceToolId: "write",
			mountedToolId: "write",
			transport: "mcp",
			upstreamOperation: "write",
			endpointDigest: "c".repeat(64),
			effectiveToolDigest: "d".repeat(64),
			authBindingDigest: "e".repeat(64),
			acceptsEmptyArguments: true,
			providerId: "example",
			connectionScope: "user",
			requestedScopes: [],
		},
	},
}));
vi.mock("@/components/kumo/checkbox", async () => {
	const React = await import("react");
	return {
		Checkbox: ({ label, checked, onCheckedChange }: any) =>
			React.createElement(
				"label",
				null,
				React.createElement("input", {
					type: "checkbox",
					checked,
					onChange: (event: any) => onCheckedChange(event.target.checked),
				}),
				label,
			),
	};
});
vi.mock("@/components/kumo/sheet", async () => {
	const React = await import("react");
	const passthrough = ({ children }: any) =>
		React.createElement("div", null, children);
	const Context = React.createContext(false);
	return {
		Sheet: ({ open, children }: any) =>
			React.createElement(Context.Provider, { value: open }, children),
		SheetContent: ({ children }: any) =>
			React.useContext(Context)
				? React.createElement("div", null, children)
				: null,
		SheetDescription: passthrough,
		SheetHeader: passthrough,
		SheetTitle: passthrough,
	};
});
vi.mock("@/components/kumo/select", async () => {
	const React = await import("react");
	return {
		Select: ({ children, value, onValueChange }: any) =>
			React.createElement(
				"select",
				{ value, onChange: (e: any) => onValueChange(e.target.value) },
				children,
			),
		SelectContent: ({ children }: any) => children,
		SelectItem: ({ children, value }: any) =>
			React.createElement("option", { value }, children),
		SelectTrigger: ({ children }: any) => children,
		SelectValue: () => null,
	};
});
vi.mock("@/components/kumo/switch", async () => {
	const React = await import("react");
	return {
		Switch: ({ checked, onCheckedChange, ...props }: any) =>
			React.createElement("input", {
				...props,
				type: "checkbox",
				checked,
				onChange: (e: any) => onCheckedChange(e.target.checked),
			}),
	};
});
vi.mock("@/lib/api", () => ({
	osApi: {
		mcpGovernance: {
			prepareTenantToolPolicy: h.prepareRule,
			probeProviderIdentityProfile: h.probeAccount,
			prepareHybridTenantToolPolicy: h.prepareHybrid,
			createTenantToolPolicy: h.saveRule,
			revokeTenantToolPolicy: h.revokeRule,
			prepareProviderIdentityProfile: h.prepareProfile,
			createProviderIdentityProfile: h.saveProfile,
			revokeProviderIdentityProfile: h.revokeProfile,
		},
	},
}));
vi.mock("@/lib/os-query-options", () => {
	const query = (key: string, data: unknown) => ({
		queryOptions: () => ({ queryKey: [key], queryFn: async () => data }),
		key: () => [key],
	});
	return {
		osQuery: {
			mcpGovernance: {
				listDeletedTenantPolicyFences: query("deleted", {
					items: [
						{
							rootAppId: "root",
							mountedToolId: "write",
							revisionId: "deleted-rule",
							subjectKey: JSON.stringify(["user", "owner"]),
							sourceAppId: "source",
							sourceToolId: "write",
						},
						{
							rootAppId: "root",
							mountedToolId: "write",
							revisionId: "unknown-rule",
							sourceAppId: "source",
							sourceToolId: "write",
							subjectKey: null,
						},
					],
				}),
				listTenantToolPolicies: query("rules", {
					items: [
						{
							id: "old-rule",
							toolRowId: "t",
							revokedAt: null,
							mountDescriptor: h.descriptor,
							policySet: {
								evaluatorVersion: 1,
								defaultDisposition: "ask",
								rules: [
									{
										id: "one",
										predicate: {
											version: 1,
											schema: {
												type: "object",
												properties: {},
												required: [],
												additionalProperties: false,
											},
										},
										effect: {
											disposition: "ask",
											riskTier: "bounded_write",
											blastRadius: "single_resource",
										},
									},
								],
							},
						},
						{
							id: "revoked-rule",
							toolRowId: "t",
							revokedAt: "2026-01-01",
							mountDescriptor: h.descriptor,
							policySet: {
								evaluatorVersion: 1,
								defaultDisposition: "ask",
								rules: [
									{
										id: "one",
										predicate: {
											version: 1,
											schema: {
												type: "object",
												properties: {},
												required: [],
												additionalProperties: false,
											},
										},
										effect: {
											disposition: "ask",
											riskTier: "bounded_write",
											blastRadius: "single_resource",
										},
									},
								],
							},
						},
					],
				}),
				listProviderIdentityProfiles: query("profiles", {
					items: [
						{
							id: "old-profile",
							revokedAt: null,
							mount: {
								rootAppId: "root",
								mountedToolId: "write",
								providerId: "example",
								connectionScope: "tenant",
								connectionInstanceId: "picker-connection-id",
							},
							profile: { operation: "identity", selectors: [["id"]] },
						},
					],
				}),
				listMachineProviderProbes: query("proofs", { items: [] }),
				listMachinePolicyInventory: query("inventory", { items: [] }),
			},
			mcpServer: { previewToolScopes: query("tools", { toolScopes: {} }) },
		},
	};
});
vi.mock("@/lib/query-options/apps", () => ({
	installedAppsQueryOptions: () => ({
		queryKey: ["apps"],
		queryFn: async () => ({ data: [{ id: "root", name: "Sample app" }] }),
		initialPageParam: 0,
		getNextPageParam: () => undefined,
	}),
}));
import { TenantToolPolicies } from "./tenant-tool-policies";
let dispose: (() => void) | undefined;
afterEach(() => {
	dispose?.();
	dispose = undefined;
	vi.clearAllMocks();
});
const flush = async () => {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30));
	});
};
function mount(element: React.ReactNode) {
	const node = document.createElement("div");
	document.body.append(node);
	const root = createRoot(node);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	act(() =>
		root.render(
			<QueryClientProvider client={client}>{element}</QueryClientProvider>,
		),
	);
	dispose = () => {
		act(() => root.unmount());
		node.remove();
		client.clear();
	};
	return node;
}
function change(element: Element, value: string) {
	const proto =
		element instanceof HTMLTextAreaElement
			? HTMLTextAreaElement.prototype
			: element instanceof HTMLSelectElement
				? HTMLSelectElement.prototype
				: HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
	act(() => {
		setter.call(element, value);
		element.dispatchEvent(
			new Event(element instanceof HTMLSelectElement ? "change" : "input", {
				bubbles: true,
			}),
		);
	});
}
function click(node: HTMLElement, label: string) {
	const button = [...node.querySelectorAll("button")].find(
		(el) => el.textContent?.trim() === label,
	);
	expect(button, label).toBeTruthy();
	act(() => button!.click());
}

async function reviewProfile(node: HTMLElement) {
	h.probeAccount.mockResolvedValue({
		resultReceiptId: "receipt",
		credentialSummary: { scope: "user" },
	});
	h.prepareHybrid.mockResolvedValue({
		preparationId: "receipt",
		descriptorDigest: "digest",
		descriptor: h.descriptor,
	});
	const select = [...node.querySelectorAll("select")].find((entry) =>
		[...entry.options].some((option) => option.value === "old-profile"),
	)!;
	expect(select.querySelector('option[value="old-profile"]')?.textContent).toBe(
		"Sample app · Write · tenant connection",
	);
	change(select, "old-profile");
	expect(node.textContent).not.toContain("picker-connection-id");
	click(node, "Connection details for Sample app · Write · tenant connection");
	expect(node.textContent).toContain("picker-connection-id");
	click(node, "Verify account and review action");
	await flush();
}

describe("policy owner interaction", () => {
	it("shows loading states in the rules section until the lists load", async () => {
		const node = mount(<TenantToolPolicies canChange />);
		const section = node.querySelector(
			'[aria-label="Rules for connected apps"]',
		)!;
		const rulesLoading = '[role="status"][aria-label="Loading tool rules"]';
		const deletedLoading =
			'[role="status"][aria-label="Loading deleted rules"]';

		expect(section.querySelector(rulesLoading)).not.toBeNull();
		expect(section.querySelector(deletedLoading)).not.toBeNull();

		await flush();

		expect(section.querySelector(rulesLoading)).toBeNull();
		expect(section.querySelector(deletedLoading)).toBeNull();
		expect(section.textContent).toContain("Saved record");
		expect(section.textContent).toContain("Deleted rule");
	});

	it("asks before revoking a rule and keeps it when cancelled", async () => {
		h.revokeRule.mockResolvedValue({});
		const node = mount(<TenantToolPolicies canChange />);
		await flush();
		const revoke = node.querySelector<HTMLButtonElement>(
			'button[aria-label^="Revoke rule for"]',
		)!;
		expect(revoke.getAttribute("aria-label")).toContain("old-rule");
		act(() => revoke.click());
		await flush();
		const dialog = document.body.querySelector('[role="alertdialog"]')!;
		expect(dialog.textContent).toContain("Revoke rule for write");
		expect(h.revokeRule).not.toHaveBeenCalled();
		act(() =>
			[...dialog.querySelectorAll("button")]
				.find((b) => b.textContent?.trim() === "Cancel")!
				.click(),
		);
		await flush();
		expect(h.revokeRule).not.toHaveBeenCalled();
		act(() => revoke.click());
		await flush();
		act(() =>
			[
				...document.body
					.querySelector('[role="alertdialog"]')!
					.querySelectorAll("button"),
			]
				.find((b) => b.textContent?.trim() === "Revoke rule")!
				.click(),
		);
		await flush();
		expect(h.revokeRule).toHaveBeenCalledWith({ id: "old-rule" });
	});
	it("re-reviews an edit and submits the exact previous revision", async () => {
		h.prepareRule.mockResolvedValue({
			preparationId: "receipt",
			descriptorDigest: "digest",
			descriptor: {
				mountedToolId: "write",
				providerId: "example",
				upstreamOperation: "write",
			},
		});
		h.saveRule.mockResolvedValue({});
		const node = mount(<TenantToolPolicies canChange />);
		await flush();
		click(node, "Edit rule");
		await reviewProfile(node);
		click(node, "Save rule");
		await flush();
		expect(h.saveRule).toHaveBeenCalledWith(
			expect.objectContaining({ expectedRevisionId: "old-rule" }),
		);
	});
	it("saves a rule whose predicate matches only the reviewed request shape", async () => {
		h.prepareRule.mockResolvedValue({
			preparationId: "receipt",
			descriptorDigest: "digest",
			descriptor: {
				mountedToolId: "write",
				providerId: "example",
				upstreamOperation: "write",
				connectionInstanceId: "account",
			},
		});
		h.saveRule.mockResolvedValue({});
		const node = mount(<TenantToolPolicies canChange />);
		await flush();
		click(node, "Add rule");
		change(node.querySelector("select")!, "root");
		change(node.querySelector("#policy-mounted-tool")!, "write");
		act(() =>
			[...node.querySelectorAll("label")]
				.find((label) => label.textContent?.includes("Enter request as JSON"))!
				.querySelector("input")!
				.click(),
		);
		change(
			node.querySelector("#policy-example")!,
			JSON.stringify({
				resource: { id: "one", text: "sample" },
				changes: [{ kind: "set", value: "example" }],
			}),
		);
		await reviewProfile(node);
		const textField = [...node.querySelectorAll("fieldset")].find(
			(f) => f.querySelector("legend")?.textContent === "resource.text",
		)!;
		const labels = [...textField.querySelectorAll("label")];
		const any = labels
			.find((l) => l.textContent?.includes("Allow any non-blank text"))!
			.querySelector("input")!;
		act(() => any.click());
		click(node, "Save rule");
		await flush();
		const saved = h.saveRule.mock.calls[0]![0].policySet.rules[0].predicate;
		expect(
			matchesTenantPolicyPredicate(saved, {
				resource: { id: "one", text: "changed" },
				changes: [{ kind: "set", value: "example" }],
			}),
		).toBe(true);
		expect(
			matchesTenantPolicyPredicate(saved, {
				resource: { id: "one", text: "changed", extra: true },
				changes: [{ kind: "set", value: "example" }],
			}),
		).toBe(false);
		expect(
			matchesTenantPolicyPredicate(saved, {
				resource: { id: "one", text: "changed" },
				changes: [],
			}),
		).toBe(false);
	});
});
