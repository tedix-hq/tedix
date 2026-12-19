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
import { skillCatalogQueryOptions } from "@/lib/query-options/skills";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const providerId = "fictional-mail";
const accountId = "10000000-0000-4000-8000-000000000001";
const tediId = "20000000-0000-4000-8000-000000000001";
const skillId = "30000000-0000-4000-8000-000000000001";
const roster = {
	data: [{ id: tediId, name: "researcher", displayName: "Researcher" }],
	total: 1,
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
	seedRoster = true,
}: {
	connectionInstanceId?: string;
	seedPolicy?: boolean;
	seedRoster?: boolean;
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
	if (seedRoster)
		client.setQueryData<unknown>(tediRosterQueryOptions(100).queryKey, roster);
	client.setQueryData<unknown>(skillCatalogQueryOptions(100).queryKey, catalog);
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
	const view = await mount({ seedPolicy: false, seedRoster: false });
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
