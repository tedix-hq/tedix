import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	getConsumerGrants: vi.fn(),
	setConsumerGrants: vi.fn(),
	listTedis: vi.fn(),
	listSkills: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		connections: {
			getConsumerGrants: mocks.getConsumerGrants,
			setConsumerGrants: mocks.setConsumerGrants,
		},
		tedis: { list: mocks.listTedis },
		skills: { listByOrg: mocks.listSkills },
	},
}));

import { ConnectionConsumerGrantsEditor } from "./connection-consumer-grants";
import { osQuery } from "@/lib/os-query-options";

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

async function mount({
	connectionInstanceId,
	seedPolicy = true,
}: {
	connectionInstanceId?: string;
	seedPolicy?: boolean;
} = {}) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, staleTime: Infinity },
			mutations: { retry: false },
		},
	});
	const input = {
		providerId,
		scope: "tenant" as const,
		...(connectionInstanceId ? { connectionInstanceId } : {}),
	};
	if (seedPolicy)
		client.setQueryData(
			osQuery.connections.getConsumerGrants.queryOptions({ input }).queryKey,
			{ mode: "all" },
		);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<ConnectionConsumerGrantsEditor
					providerId={providerId}
					connectionInstanceId={connectionInstanceId}
					accountLabel="Work account"
					canManage
					scope="tenant"
				/>
			</QueryClientProvider>,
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

it("shows a labelled checkbox-list skeleton until access settings first load", async () => {
	const firstRead = Promise.withResolvers<{ mode: "all" }>();
	mocks.getConsumerGrants.mockReturnValueOnce(firstRead.promise);
	const view = await mount({ seedPolicy: false });
	const status = view.host.querySelector(
		'[role="status"][aria-label="Loading who can use this connection"]',
	);
	expect(status?.textContent).toContain("Tedis");
	expect(status?.textContent).toContain("Skill revisions");
	expect(
		status?.querySelectorAll('[data-slot="skeleton"]').length,
	).toBeGreaterThan(0);
	expect(view.host.textContent).not.toContain("Loading access settings…");

	firstRead.resolve({ mode: "all" });
	await flush();
	expect(view.host.querySelector('[role="status"]')).toBeNull();
});

it("keeps the skeleton instead of unavailable tedis while the roster loads", async () => {
	const rosterRead = Promise.withResolvers<typeof roster>();
	mocks.listTedis.mockReturnValueOnce(rosterRead.promise);
	mocks.getConsumerGrants.mockResolvedValueOnce({
		mode: "selected",
		tediIds: [tediId],
		skills: [],
	});
	const view = await mount({ seedPolicy: false });
	expect(
		view.host.querySelector(
			'[role="status"][aria-label="Loading who can use this connection"]',
		),
	).not.toBeNull();
	expect(view.host.textContent).not.toContain("Unavailable tedi");
	expect(view.host.querySelector('[role="checkbox"]')).toBeNull();

	rosterRead.resolve(roster);
	await flush();
	expect(view.host.querySelector('[data-slot="skeleton"]')).toBeNull();
	expect(view.host.textContent).not.toContain("Unavailable tedi");
	expect(view.host.textContent).toContain("Researcher");
});

it("saves named tedis and the exact selected skill revision for one account", async () => {
	const refresh = Promise.withResolvers<{
		mode: "selected";
		tediIds: string[];
		skills: Array<{ id: string; revision: number }>;
	}>();
	mocks.getConsumerGrants.mockReturnValueOnce(refresh.promise);
	const view = await mount({ connectionInstanceId: accountId });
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
	expect(mocks.getConsumerGrants).toHaveBeenCalledOnce();
	expect(view.host.querySelector('[role="status"]')).toBeNull();
	expect(view.host.querySelector('[data-slot="skeleton"]')).toBeNull();
	expect(view.host.querySelectorAll('[role="checkbox"]')).toHaveLength(2);

	refresh.resolve({
		mode: "selected",
		tediIds: [tediId],
		skills: [{ id: skillId, revision: 7 }],
	});
	await flush();
	expect(view.host.querySelector('[role="status"]')?.textContent).toBe(
		"Who can use this was saved.",
	);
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

it("requires a successful fresh read before saving", async () => {
	mocks.getConsumerGrants.mockRejectedValueOnce(new Error("unavailable"));
	const view = await mount({ seedPolicy: false });
	expect(view.host.textContent).toContain("Access settings are unavailable");
	expect(view.button("Save who can use this")).toBeUndefined();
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

	const view = await mount({ seedPolicy: false });
	const checkbox = (label: string) =>
		[...view.host.querySelectorAll<HTMLElement>('[role="checkbox"]')].find(
			(box) => box.parentElement?.textContent?.trim() === label,
		);
	expect(
		view.host.querySelector(
			'[role="status"][aria-label="Loading who can use this connection"]',
		),
	).not.toBeNull();
	expect(view.host.textContent).not.toContain("Unavailable tedi");
	expect(view.host.textContent).not.toContain("Unavailable skill");

	secondSkillPage.reject(new Error("Second page unavailable"));
	await flush();
	expect(view.host.textContent).toContain("Access settings are unavailable");
	expect(view.host.textContent).not.toContain("Unavailable skill");
	await view.click(view.button("Retry"));

	expect(checkbox("Tedi 149")?.getAttribute("aria-checked")).toBe("true");
	expect(checkbox("Skill 150 · revision 6")?.getAttribute("aria-checked")).toBe(
		"true",
	);
	const lastTedi = checkbox("Tedi 150")!;
	const lastSkill = checkbox("Skill 150 · revision 7")!;
	expect(lastTedi.getAttribute("aria-checked")).toBe("false");
	expect(lastSkill.getAttribute("aria-checked")).toBe("false");
	await view.click(lastTedi.parentElement!.querySelector("input")!);
	await view.click(lastSkill.parentElement!.querySelector("input")!);
	expect(lastTedi.getAttribute("aria-checked")).toBe("true");
	expect(lastSkill.getAttribute("aria-checked")).toBe("true");
	expect(view.button("Save who can use this").disabled).toBe(false);
});
