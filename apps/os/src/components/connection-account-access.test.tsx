import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	listAccess: vi.fn(),
	listTedis: vi.fn(),
	listSkills: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		connections: { listOrganizationAccountAccess: mocks.listAccess },
		tedis: { list: mocks.listTedis },
		skills: { listByOrg: mocks.listSkills },
	},
}));

import { ConnectionAccountAccess } from "./connection-account-access";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date("2026-12-10T12:00:00.000Z");
const tediId = "20000000-0000-4000-8000-000000000001";
const skillId = "30000000-0000-4000-8000-000000000001";
const base = {
	credentialEvidence: "recorded_grant",
	ownerClass: "organization",
	ownerUserId: null,
	accountGrants: null,
	resourceConsents: [],
};
const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
	vi.clearAllMocks();
	mocks.listTedis.mockResolvedValue({
		data: [{ id: tediId, name: "researcher", displayName: "Researcher" }],
		total: 1,
	});
	mocks.listSkills.mockResolvedValue({
		entries: [{ id: skillId, title: "Research brief", revision: 7 }],
		total: 1,
	});
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function mount(accounts: unknown[]) {
	mocks.listAccess.mockResolvedValue({
		organizationId: "40000000-0000-4000-8000-000000000001",
		accounts,
		hasMore: false,
		verificationComplete: true,
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<ConnectionAccountAccess now={NOW} />
			</QueryClientProvider>,
		);
	});
	await act(async () => {
		await new Promise((done) => setTimeout(done, 20));
	});
	cleanups.push(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	});
	return host;
}

const accounts = [
	{
		...base,
		providerId: "fictional-mail",
		accountId: "10000000-0000-4000-8000-000000000001",
		label: "Work",
		providerGrants: {
			mode: "selected",
			tediIds: [tediId],
			skills: [{ id: skillId, revision: 7 }],
		},
		lastUsedAt: "2026-12-09T12:00:00.000Z",
	},
	{
		...base,
		providerId: "fictional-files",
		accountId: "10000000-0000-4000-8000-000000000002",
		label: "Archive",
		providerGrants: { mode: "all" },
		lastUsedAt: null,
	},
];

it("shows one row per account with allowed agents, skills and last use", async () => {
	const host = await mount(accounts);
	const rows = host.querySelectorAll("[data-account-row]");
	expect(rows).toHaveLength(2);
	expect(rows[0]?.textContent).toContain("fictional-mail · Work");
	expect(rows[0]?.textContent).toContain("Researcher");
	expect(rows[0]?.textContent).toContain("Research brief (revision 7)");
	expect(rows[0]?.textContent).toContain("1d ago");
	expect(rows[1]?.textContent).toContain("Everyone in the organization");
	expect(rows[1]?.textContent).toContain("No recorded use");
});

it("the stale filter keeps only accounts without recent use", async () => {
	const host = await mount(accounts);
	await act(async () => {
		host
			.querySelector<HTMLElement>('[aria-label="Show only stale accounts"]')
			?.click();
	});
	const rows = host.querySelectorAll("[data-account-row]");
	expect(rows).toHaveLength(1);
	expect(rows[0]?.textContent).toContain("fictional-files");
});

it("shows an empty state when no accounts are connected", async () => {
	const host = await mount([]);
	expect(host.querySelectorAll("[data-account-row]")).toHaveLength(0);
	expect(host.textContent).toContain("No connected accounts yet");
});
