import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const harness = vi.hoisted(() => ({
	permissions: [] as string[],
	listSkills: vi.fn(),
	getGrant: vi.fn(),
	getSource: vi.fn(),
	listProposals: vi.fn(),
	getProposal: vi.fn(),
	withdraw: vi.fn(),
	members: vi.fn(),
	setGrant: vi.fn(),
	propose: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		members: { listMembers: harness.members },
		skills: {
			setWorkspaceDraftGrant: harness.setGrant,
			proposeWorkspaceRevision: harness.propose,
			getWorkspaceDraftProposal: harness.getProposal,
			withdrawWorkspaceDraftProposal: harness.withdraw,
		},
	},
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: {
			authority: { permissions: harness.permissions },
			organization: { id: "org-fixture" },
		},
	}),
}));
vi.mock("@/lib/os-query-options", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/os-query-options")>();
	const endpoint = (
		name: string,
		fetch: (input: unknown) => Promise<unknown>,
	) => ({
		key: () => [name],
		queryOptions: ({ input }: { input: unknown }) => ({
			queryKey: [name, input],
			queryFn: () => fetch(input),
		}),
	});
	return {
		osQuery: {
			members: actual.osQuery.members,
			skills: {
				listByOrg: endpoint("listSkills", harness.listSkills),
				getWorkspaceDraftGrant: endpoint("grant", harness.getGrant),
				listWorkspaceDraftProposals: endpoint(
					"proposals",
					harness.listProposals,
				),
				getWorkspaceDraftProposal: endpoint("proposal", harness.getProposal),
			},
		},
		osQueryKeys: { skills: () => ["skill"], skillRuns: () => ["runs"] },
	};
});
vi.mock("@/lib/query-options/skills", () => ({
	skillDetailQueryOptions: (id: string) => ({
		queryKey: ["skill", id],
		queryFn: () => harness.getSource(id),
	}),
	// Read by the shared draft dialog an owner opens from a saved proposal.
	skillRunsQueryOptions: (id: string) => ({
		queryKey: ["runs", id],
		queryFn: () => Promise.resolve({ runs: [] }),
	}),
	skillRevisionsQueryOptions: (id: string) => ({
		queryKey: ["revisions", id],
	}),
}));
vi.mock("@/lib/query-options/tedis", () => ({
	tediRosterQueryOptions: () => ({
		queryKey: ["tedis"],
		queryFn: () => Promise.resolve({ data: [] }),
	}),
}));
vi.mock("@tanstack/react-router", () => ({
	Link: (props: { children?: unknown }) => <a>{String(props.children)}</a>,
}));

import { WorkspaceSkillDraftPanel } from "./workspace-skill-draft-panel";
import { WorkspaceSkillDrafts } from "./workspace-skill-drafts";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const RESOURCE_ID = "22222222-2222-4222-8222-222222222222";
const PROPOSAL_ID = "33333333-3333-4333-8333-333333333333";
const resource = {
	id: RESOURCE_ID,
	workspaceId: WORKSPACE_ID,
	providerId: "tedix",
	resourceType: "skill",
	providerResourceId: "research-skill",
	name: "Research skill",
	status: "active",
} as OsWorkspaceResource;
const source = {
	id: "research-skill",
	title: "Research skill",
	revision: 4,
	content: "# Research\n\nRead the source.",
	files: { "scripts/workflow.ts": "export default { run() { return 1; } };" },
};

function receipt() {
	return {
		workspaceId: WORKSPACE_ID,
		resourceId: RESOURCE_ID,
		humanActivationRequired: true,
		canWithdraw: true,
		proposal: {
			id: PROPOSAL_ID,
			memberId: "member-agent",
			skillId: source.id,
			sourceRevision: 4,
			baseContent: source.content,
			baseFiles: source.files,
			content: "# Research\n\nRead and cite the source.",
			files: source.files,
			reason: "Include citations in each result.",
			status: "pending",
			withdrawnAt: null,
			createdAt: "2026-10-21T20:00:00.000Z",
		},
	};
}

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 6; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}
async function mount() {
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceSkillDrafts workspaceId={WORKSPACE_ID} resource={resource} />
			</QueryClientProvider>,
		),
	);
	await flush();
}
function button(text: string) {
	const result = [...document.querySelectorAll("button")].find((item) =>
		item.textContent?.includes(text),
	);
	if (!result) throw new Error(`Missing button: ${text}`);
	return result;
}
async function click(target: HTMLElement) {
	act(() => target.click());
	await flush();
}
function fill(label: string, value: string) {
	const target = document.querySelector(`[aria-label="${label}"]`);
	if (!(target instanceof HTMLTextAreaElement))
		throw new Error(`Missing textarea: ${label}`);
	const setter = Object.getOwnPropertyDescriptor(
		HTMLTextAreaElement.prototype,
		"value",
	)?.set;
	if (!setter) throw new Error("Missing textarea value setter");
	act(() => {
		setter.call(target, value);
		target.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	harness.permissions = [];
	harness.getGrant.mockResolvedValue({
		effective: true,
		grant: {
			enabled: true,
			expiresAt: new Date(Date.now() + 86400_000).toISOString(),
		},
	});
	harness.getSource.mockResolvedValue({ entry: source });
	harness.listProposals.mockResolvedValue({ proposals: [] });
	harness.getProposal.mockResolvedValue(receipt());
	harness.propose.mockResolvedValue(receipt());
	harness.members.mockResolvedValue({
		data: [
			{
				id: "member-agent",
				name: "Assistant",
				email: "agent@example.test",
				status: "active",
			},
		],
		pagination: { offset: 0, limit: 100, total: 1, hasMore: false },
	});
	harness.setGrant.mockResolvedValue({
		grant: {
			enabled: true,
			memberId: "member-agent",
			workspaceId: WORKSPACE_ID,
			resourceId: RESOURCE_ID,
		},
	});
	client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	client.clear();
	container.remove();
});

describe("workspace skill draft safety and usability", () => {
	it("replaces a failed member picker with an error and reloads it on Retry", async () => {
		harness.permissions = ["team:manage"];
		harness.members.mockRejectedValueOnce(new Error("Member list unavailable"));
		const pickerLabel = '[aria-label="Draft access for Research skill"]';

		await mount();

		expect(container.textContent).toContain("Members could not be loaded");
		expect(container.querySelector(pickerLabel)).toBeNull();

		await click(button("Retry"));

		expect(harness.members).toHaveBeenCalledTimes(2);
		expect(container.textContent).not.toContain("Members could not be loaded");
		const picker = container.querySelector<HTMLElement>(pickerLabel);
		if (!picker)
			throw new Error("Missing draft-access member picker after retry");
		await click(picker);
		expect(document.body.textContent).toContain("agent@example.test");
	});

	it("sends only the initial list and the final query for a ten-character search", async () => {
		harness.permissions = ["team:manage"];
		harness.listSkills.mockResolvedValue({ entries: [] });
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceSkillDraftPanel workspaceId={WORKSPACE_ID} resources={[]} />
				</QueryClientProvider>,
			),
		);
		await flush();
		await click(button("Link an existing skill"));
		const input = document.querySelector<HTMLInputElement>(
			'[aria-label="Find existing skill"]',
		);
		if (!input) throw new Error("Missing skill search input");
		const valueSetter = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		if (!valueSetter) throw new Error("Missing input value setter");

		vi.useFakeTimers();
		try {
			let query = "";
			for (const character of "skill-name") {
				query += character;
				act(() => {
					valueSetter.call(input, query);
					input.dispatchEvent(new Event("input", { bubbles: true }));
				});
				await act(() => vi.advanceTimersByTimeAsync(50));
			}
			expect(input.value).toBe("skill-name");
			expect(harness.listSkills).toHaveBeenCalledTimes(1);

			await act(() => vi.advanceTimersByTimeAsync(200));
			expect(harness.listSkills).toHaveBeenCalledTimes(2);
			expect(harness.listSkills).toHaveBeenLastCalledWith(
				expect.objectContaining({ query: "skill-name" }),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows a skeleton while opening a saved draft and lets the user retry a failed read", async () => {
		harness.listProposals.mockResolvedValue({
			proposals: [receipt().proposal],
		});
		const pendingDraft = Promise.withResolvers<never>();
		harness.getProposal.mockReturnValueOnce(pendingDraft.promise);
		await mount();
		await click(button("View pending draft"));
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.querySelector('[data-slot="skeleton"]')).toBeInstanceOf(
			HTMLElement,
		);
		pendingDraft.reject(new Error("Malformed Orpc Error Response"));
		await flush();
		expect(document.body.textContent).toContain(
			"The saved draft could not be loaded.",
		);
		expect(document.body.textContent).not.toContain(
			"Malformed Orpc Error Response",
		);
		await click(button("Retry"));
		expect(document.body.textContent).toContain("Withdraw my draft");
		expect(dialog?.querySelector('[data-slot="skeleton"]')).toBeNull();
		expect(harness.getProposal).toHaveBeenCalledTimes(2);
	});

	it("reuses the same request receipt after an uncertain failure and retains the proposed edits", async () => {
		harness.propose.mockRejectedValueOnce(
			new Error(
				"Response unavailable; check the saved receipt before retrying.",
			),
		);
		await mount();
		await click(button("Propose changes"));
		fill("Draft skill instructions", receipt().proposal.content);
		fill("Draft change reason", receipt().proposal.reason);
		await click(button("Save draft for review"));
		expect(document.body.textContent).toContain("Response unavailable");
		expect(
			(
				document.querySelector(
					'[aria-label="Draft skill instructions"]',
				) as HTMLTextAreaElement
			).value,
		).toBe(receipt().proposal.content);
		const first = harness.propose.mock.calls[0]?.[0];
		await click(button("Save draft for review"));
		expect(harness.propose).toHaveBeenCalledTimes(2);
		expect(harness.propose.mock.calls[1]?.[0]).toEqual(first);
		expect(first.requestId).toMatch(/^[0-9a-f-]{36}$/);
		expect(document.body.textContent).toContain("Pending owner review");
	});

	it("can grant draft access to member 101, distinguishing matching names by email", async () => {
		harness.permissions = ["team:manage"];
		harness.members
			.mockResolvedValueOnce({
				data: Array.from({ length: 100 }, (_, index) => ({
					id: index === 0 ? "other-agent" : `member-${index}`,
					name: index === 0 ? "Assistant" : `Member ${index}`,
					email:
						index === 0 ? "other@example.test" : `member-${index}@example.test`,
					status: "active",
				})),
				pagination: { offset: 0, limit: 100, total: 101, hasMore: true },
			})
			.mockResolvedValueOnce({
				data: [
					{
						id: "member-agent",
						name: "Assistant",
						email: "agent@example.test",
						status: "active",
					},
				],
				pagination: { offset: 100, limit: 100, total: 101, hasMore: false },
			});
		const expiresAt = "2026-12-01T12:34:56.000Z";
		harness.getGrant.mockImplementation(async (input) => ({
			effective: input.memberId === "member-agent",
			grant:
				input.memberId === "member-agent"
					? {
							memberId: input.memberId,
							workspaceId: WORKSPACE_ID,
							resourceId: RESOURCE_ID,
							skillId: source.id,
							enabled: true,
							expiresAt,
						}
					: null,
		}));
		await mount();
		await click(button("Load more members"));
		expect(harness.members).toHaveBeenLastCalledWith(
			{
				organizationId: "org-fixture",
				limit: 100,
				offset: 100,
				status: "active",
			},
			expect.anything(),
		);
		const picker = document.querySelector<HTMLElement>(
			'[aria-label="Draft access for Research skill"]',
		);
		if (!picker) throw new Error("Missing draft-access member picker");
		await click(picker);
		const option = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		].find(
			(item) =>
				item.textContent?.includes("agent@example.test") &&
				!item.textContent?.includes("other@example.test"),
		);
		if (!option) throw new Error("Exact member email is not shown");
		expect(option.textContent).toContain("Assistant · agent@example.test");
		expect(document.body.textContent).toContain("other@example.test");
		await click(option);
		expect(harness.getGrant).toHaveBeenCalledWith({
			workspaceId: WORKSPACE_ID,
			resourceId: RESOURCE_ID,
			memberId: "member-agent",
		});
		const readback = document.querySelector(
			'[aria-label="Selected member draft access"]',
		);
		expect(readback?.textContent).toContain(
			"agent@example.test · Research skill",
		);
		expect(readback?.textContent).not.toContain(WORKSPACE_ID);
		expect(readback?.textContent).not.toContain(RESOURCE_ID);
		expect(readback?.textContent).not.toContain(source.id);
		expect(readback?.textContent).not.toContain(expiresAt);
		expect(readback?.textContent).toContain("Skill: Research skill");
		expect(readback?.textContent).toMatch(/Expires: \w+ \d{1,2}, 2026/);
		expect(readback?.textContent).toContain("Draft access allowed.");
		await click(button("Allow drafts for 7 days"));
		expect(harness.setGrant).toHaveBeenCalledWith(
			expect.objectContaining({
				workspaceId: WORKSPACE_ID,
				resourceId: RESOURCE_ID,
				memberId: "member-agent",
				enabled: true,
				expiresAt: expect.any(String),
			}),
		);
		const expiry = Date.parse(harness.setGrant.mock.calls[0]?.[0].expiresAt);
		expect(expiry).toBeGreaterThan(Date.now());
		expect(expiry).toBeLessThanOrEqual(Date.now() + 7 * 86400_000);
		expect(document.body.textContent).toContain(
			"Draft access saved for this skill and workspace.",
		);
		await click(picker);
		const other = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		].find((item) => item.textContent?.includes("other@example.test"));
		if (!other) throw new Error("Missing other member");
		await click(other);
		expect(document.body.textContent).not.toContain(
			"Draft access saved for this skill and workspace.",
		);
		expect(
			document.querySelector('[aria-label="Selected member draft access"]')
				?.textContent,
		).toContain("No current draft access.");
		expect(harness.getGrant).toHaveBeenCalledWith({
			workspaceId: WORKSPACE_ID,
			resourceId: RESOURCE_ID,
			memberId: "other-agent",
		});
	});
});
