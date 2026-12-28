import { ConnectionInventoryRowSchema } from "@tedix/api-contract/schemas/connection-inventory";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	getConsumerGrants: vi.fn(),
	setConsumerGrants: vi.fn(),
	listTedis: vi.fn(),
	listSkills: vi.fn(),
	listInbox: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		connections: {
			getConsumerGrants: mocks.getConsumerGrants,
			setConsumerGrants: mocks.setConsumerGrants,
		},
		tedis: { list: mocks.listTedis },
		skills: { listByOrg: mocks.listSkills },
		workInteractions: { listInbox: mocks.listInbox },
	},
}));

import { ConnectionConsumerGrantsEditor } from "./connection-consumer-grants";
import { renderAccountGrants } from "./connections-account-grants";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const providerId = "fictional-mail";
const accountId = "10000000-0000-4000-8000-000000000001";
const tediId = "20000000-0000-4000-8000-000000000001";
const skillId = "30000000-0000-4000-8000-000000000001";
const roster = {
	data: [{ id: tediId, name: "researcher", displayName: "Researcher" }],
	pagination: { limit: 100, offset: 0, total: 1, hasMore: false },
};
const catalog = {
	entries: [{ id: skillId, title: "Research brief", revision: 7 }],
	total: 1,
};

const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getConsumerGrants.mockResolvedValue({ mode: "all" });
	mocks.setConsumerGrants.mockResolvedValue({ success: true });
	mocks.listTedis.mockResolvedValue(roster);
	mocks.listSkills.mockResolvedValue(catalog);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function flush() {
	await act(async () => {
		await new Promise((done) => setTimeout(done, 20));
	});
}

async function mount(
	connectionInstanceId?: string,
	content: ReactNode = (
		<ConnectionConsumerGrantsEditor
			providerId={providerId}
			connectionInstanceId={connectionInstanceId}
			accountLabel="Work account"
			canManage
			scope="tenant"
		/>
	),
) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, staleTime: Infinity },
			mutations: { retry: false },
		},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>{content}</QueryClientProvider>,
		);
	});
	await flush();
	cleanups.push(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	});
	const button = (name: string) =>
		[...host.querySelectorAll<HTMLButtonElement>("button")].find(
			(item) => item.textContent?.trim() === name,
		)!;
	const click = async (element: HTMLElement) => {
		await act(async () => element.click());
		await flush();
	};
	return { host, button, click };
}

it("shows an app-wide block even when the personal account switch is on and links only its pending decision", async () => {
	const orgId = "40000000-0000-4000-8000-000000000001";
	const requestId = "50000000-0000-4000-8000-000000000001";
	const access = {
		organizationId: orgId,
		ownerUserId: "fictional-owner",
		scope: "user",
		providerId,
		connectionInstanceId: accountId,
		tediId,
	};
	const request = {
		id: requestId,
		orgId,
		kind: "handoff",
		creatorType: "system",
		creatorId: "tedix",
		requestedFromType: "user",
		requestedFromId: access.ownerUserId,
		subject: "Researcher requests connection access",
		metadata: { connectionAccess: access },
	};
	mocks.getConsumerGrants.mockImplementation(({ connectionInstanceId }) =>
		connectionInstanceId
			? { mode: "all" }
			: { mode: "selected", tediIds: [], skills: [] },
	);
	const cursor = { at: "2026-12-27T00:00:00.000Z", id: requestId };
	mocks.listInbox.mockImplementation(({ cursor: pageCursor }) =>
		pageCursor
			? {
					data: [{ request, canRespond: true, effectiveState: "open" }],
					nextCursor: null,
				}
			: {
					data: [
						{
							request: {
								...request,
								id: skillId,
								metadata: {
									connectionAccess: {
										...access,
										connectionInstanceId: skillId,
									},
								},
							},
							canRespond: true,
							effectiveState: "open",
						},
						{
							request: { ...request, id: tediId },
							canRespond: false,
							effectiveState: "resolved",
						},
					],
					nextCursor: cursor,
				},
	);
	const personal = renderAccountGrants({
		scope: "personal",
		canManageConnections: false,
		canManagePersonalConnections: true,
	});
	const row = ConnectionInventoryRowSchema.parse({
		provider: {
			appId: providerId,
			name: "Mail",
			description: null,
			enabled: true,
			availableScopes: [],
			logoUrl: null,
			connectionType: "oauth",
			registrationMode: "pre_registered",
			tokenScope: "user",
			supportedScopes: ["user"],
			recommendedScope: "user",
			accountMode: "multiple",
			availableAccountModes: ["multiple"],
		},
		scope: "user",
		connectionInstanceId: accountId,
		instanceLabel: "Work account",
		accountState: "present",
		accountLabel: null,
		connection: null,
		references: [],
		referencesComplete: true,
		access: "not_evaluated",
		health: "not_checked",
	});
	const { host } = await mount(accountId, personal(row));
	expect(
		host
			.querySelector('[role="switch"][aria-label$="Work account"]')
			?.getAttribute("aria-checked"),
	).toBe("true");
	await vi.waitFor(() =>
		expect(host.textContent).toContain(
			"Blocked by “All accounts of this app”.",
		),
	);
	expect(host.textContent).toContain("if their own restrictions allow it");
	expect(
		[...host.querySelectorAll("a")].map((link) => link.getAttribute("href")),
	).toEqual([`/work/interactions/${requestId}`]);
	expect(mocks.setConsumerGrants).not.toHaveBeenCalled();
});

it("blocks access changes while the policy loads and after a failed read", async () => {
	const firstRead = Promise.withResolvers<{ mode: "all" }>();
	mocks.getConsumerGrants.mockReturnValueOnce(firstRead.promise);
	const view = await mount();
	const disabledSwitch =
		'[role="switch"]:is(:disabled, [aria-disabled="true"])';
	expect(view.host.querySelector('[role="status"][aria-label]')).not.toBeNull();
	expect(view.host.querySelector(disabledSwitch)).not.toBeNull();

	firstRead.reject(new Error("unavailable"));
	await flush();
	expect(view.host.querySelector('[role="status"]')).toBeNull();
	expect(view.button("Try again")).toBeDefined();
	expect(view.host.querySelector(disabledSwitch)).not.toBeNull();
	expect(view.button("Save who can use this")).toBeUndefined();
});

it("waits for the roster before showing the selected tedi", async () => {
	const rosterRead = Promise.withResolvers<typeof roster>();
	mocks.listTedis.mockReturnValueOnce(rosterRead.promise);
	mocks.getConsumerGrants.mockResolvedValueOnce({
		mode: "selected",
		tediIds: [tediId],
		skills: [],
	});
	const view = await mount();
	expect(view.host.querySelector('[role="status"]')).not.toBeNull();
	expect(view.host.querySelector('[role="checkbox"]')).toBeNull();

	rosterRead.resolve(roster);
	await flush();
	expect(view.host.querySelector('[role="status"]')).toBeNull();
	expect(
		view.host.querySelector('[role="checkbox"][aria-checked="true"]')
			?.parentElement?.textContent,
	).toContain("Researcher");
});

it("saves named tedis and the exact selected skill revision for one account", async () => {
	const refresh = Promise.withResolvers<{
		mode: "selected";
		tediIds: string[];
		skills: Array<{ id: string; revision: number }>;
	}>();
	const view = await mount(accountId);
	mocks.getConsumerGrants.mockReturnValueOnce(refresh.promise);
	const toggle = view.host.querySelector<HTMLElement>('[role="switch"]')!;
	await view.click(toggle);
	const boxes = view.host.querySelectorAll<HTMLElement>('[role="checkbox"]');
	await view.click(boxes[0]!.parentElement!.querySelector("input")!);
	await view.click(boxes[1]!.parentElement!.querySelector("input")!);
	await view.click(view.button("Save who can use this"));
	expect(mocks.setConsumerGrants.mock.calls[0]![0]).toEqual({
		providerId,
		scope: "tenant",
		connectionInstanceId: accountId,
		policy: {
			mode: "selected",
			tediIds: [tediId],
			skills: [{ id: skillId, revision: 7 }],
		},
	});
	expect(view.host.querySelector('[role="status"]')).toBeNull();
	expect(
		view.host.querySelectorAll('[role="checkbox"][aria-checked="true"]'),
	).toHaveLength(2);

	refresh.resolve({
		mode: "selected",
		tediIds: [tediId],
		skills: [{ id: skillId, revision: 7 }],
	});
	await flush();
	expect(view.host.querySelector('[role="status"]')?.textContent).toBeTruthy();
	expect(view.button("Save who can use this")).toBeUndefined();
});

it("shows the server's reason in the alert when a save is forbidden", async () => {
	const message = "Only the connection owner can change access.";
	mocks.setConsumerGrants.mockRejectedValueOnce({ code: "FORBIDDEN", message });
	const view = await mount();
	await view.click(view.host.querySelector<HTMLElement>('[role="switch"]')!);
	await view.click(view.button("Save who can use this"));
	expect(view.host.querySelector('[role="alert"]')?.textContent).toContain(
		message,
	);
});

it("resolves and lets people select named grants beyond the first 100 entries", async () => {
	const tedis = Array.from({ length: 150 }, (_, index) => ({
		id: `tedi-${index + 1}`,
		name: `tedi-${index + 1}`,
		displayName: `Tedi ${index + 1}`,
	}));
	const skills = Array.from({ length: 150 }, (_, index) => ({
		id: `skill-${index + 1}`,
		title: `Skill ${index + 1}`,
		revision: 7,
	}));
	const secondSkillPage = Promise.withResolvers<typeof catalog>();
	mocks.getConsumerGrants.mockResolvedValue({
		mode: "selected",
		tediIds: [tedis[148]!.id],
		skills: [{ id: skills[149]!.id, revision: 6 }],
	});
	mocks.listTedis.mockImplementation(({ offset, limit }) => ({
		data: tedis.slice(offset, offset + limit),
		pagination: { offset, limit, total: 150, hasMore: offset + limit < 150 },
	}));
	mocks.listSkills.mockImplementation(({ offset, limit }) => ({
		entries: skills.slice(offset, offset + limit),
		total: 150,
	}));
	mocks.listSkills.mockImplementationOnce(() => ({
		entries: skills.slice(0, 100),
		total: 150,
	}));
	mocks.listSkills.mockReturnValueOnce(secondSkillPage.promise);

	const view = await mount();
	const checkbox = (label: string) =>
		[...view.host.querySelectorAll<HTMLElement>('[role="checkbox"]')].find(
			(box) => box.parentElement?.textContent?.trim() === label,
		);
	expect(view.host.querySelector('[role="status"]')).not.toBeNull();
	expect(view.host.querySelector('[role="checkbox"]')).toBeNull();

	secondSkillPage.reject(new Error("Second page unavailable"));
	await flush();
	expect(view.host.querySelector('[role="checkbox"]')).toBeNull();
	await view.click(view.button("Try again"));

	expect(checkbox("Tedi 149")?.getAttribute("aria-checked")).toBe("true");
	expect(
		checkbox("Skill 150 · earlier version")?.getAttribute("aria-checked"),
	).toBe("true");
	const lastTedi = checkbox("Tedi 150")!;
	const lastSkill = checkbox("Skill 150")!;
	expect(lastTedi.getAttribute("aria-checked")).toBe("false");
	expect(lastSkill.getAttribute("aria-checked")).toBe("false");
	await view.click(lastTedi.parentElement!.querySelector("input")!);
	await view.click(lastSkill.parentElement!.querySelector("input")!);
	expect(lastTedi.getAttribute("aria-checked")).toBe("true");
	expect(lastSkill.getAttribute("aria-checked")).toBe("true");
	expect(view.button("Save who can use this").disabled).toBe(false);
});
