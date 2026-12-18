import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { CoreMemory } from "./core-memory";

vi.mock("@/lib/api", () => ({
	osApi: {
		tediMemory: {
			readCore: vi.fn(),
			editCore: vi.fn(),
			readNote: vi.fn(),
			writeNote: vi.fn(),
			listCoreVersions: vi.fn(),
			restoreCoreVersion: vi.fn(),
			listRevisions: vi.fn(),
			reviewRevision: vi.fn(),
			rollbackRevision: vi.fn(),
		},
		members: { listMembers: vi.fn() },
	},
}));
vi.mock("@/lib/tedi-permissions", () => ({
	useCanManageTedis: vi.fn(() => true),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { organization: { id: "org-1" } } }),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI_ID = "11111111-1111-4111-8111-111111111111";
const api = vi.mocked(osApi.tediMemory);

function sections(people: string, project: string) {
	return [
		{
			key: "people" as const,
			title: "How this person and team work",
			text: people,
		},
		{ key: "project" as const, title: "This project", text: project },
		{
			key: "lessons" as const,
			title: "What worked and what did not",
			text: "",
		},
		{ key: "open_threads" as const, title: "Open threads", text: "" },
	];
}

function memory(people: string, project: string) {
	return {
		tediId: TEDI_ID,
		version: 3,
		sections: sections(people, project),
		usedChars: people.length + project.length,
		limitChars: 6000,
		updatedAt: "2026-12-09T10:00:00.000Z",
		notes: [{ name: "deploy-steps", description: "How we ship" }],
	};
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
	vi.clearAllMocks();
	api.readCore.mockResolvedValue(
		memory("Ada prefers short updates.", "Quarterly ledger close."),
	);
	api.listCoreVersions.mockResolvedValue({ versions: [] });
	api.listRevisions.mockResolvedValue({ revisions: [] });
	vi.mocked(osApi.members.listMembers).mockResolvedValue({
		data: [],
		pagination: { offset: 0, limit: 100, total: 0, hasMore: false },
	});
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	client.clear();
	host.remove();
});

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

async function mount() {
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<CoreMemory tediId={TEDI_ID} />
			</QueryClientProvider>,
		),
	);
	await flush();
}

function buttons(label: string, scope: ParentNode = host) {
	return [...scope.querySelectorAll("button")].filter(
		(node) => node.textContent?.trim() === label,
	);
}

async function click(button: HTMLButtonElement | undefined) {
	expect(button).toBeDefined();
	await act(async () => button!.click());
	await flush();
}

function section(title: string) {
	return [...host.querySelectorAll("li")].find(
		(li) => li.querySelector("h3")?.textContent === title,
	)!;
}

async function type(textarea: HTMLTextAreaElement, text: string) {
	const setter = Object.getOwnPropertyDescriptor(
		HTMLTextAreaElement.prototype,
		"value",
	)!.set!;
	await act(async () => {
		setter.call(textarea, text);
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

it("names an author beyond the first 100 members in the section and history", async () => {
	const person = {
		id: "33333333-3333-4333-8333-333333333333",
		organizationId: "org-1",
		userId: "user-101",
		descopeUserId: "descope-101",
		name: "Ada Later",
		email: "ada@example.test",
		avatarUrl: null,
		role: "member" as const,
		customPermissions: null,
		status: "active" as const,
		invitedAt: null,
		invitedBy: null,
		inviteAcceptedAt: null,
		lastActiveAt: null,
		createdAt: null,
		updatedAt: null,
	};
	vi.mocked(osApi.members.listMembers)
		.mockResolvedValueOnce({
			data: Array.from({ length: 100 }, (_, index) => ({
				...person,
				id: `first-page-${index}`,
				userId: `user-${index}`,
				descopeUserId: `descope-${index}`,
				name: `Member ${index}`,
			})),
			pagination: { offset: 0, limit: 100, total: 101, hasMore: true },
		})
		.mockResolvedValueOnce({
			data: [person],
			pagination: { offset: 100, limit: 100, total: 101, hasMore: false },
		});
	api.listCoreVersions.mockResolvedValue({
		versions: [
			{
				version: 1,
				sections: sections("Keep updates short.", ""),
				usedChars: 19,
				changedBy: { type: "user", id: person.userId },
				change: "Edited how the team works",
				createdAt: "2026-12-09T10:00:00.000Z",
			},
		],
	});
	await mount();

	expect(osApi.members.listMembers).toHaveBeenCalledTimes(2);
	expect(osApi.members.listMembers).toHaveBeenLastCalledWith(
		expect.objectContaining({ organizationId: "org-1", offset: 100 }),
		expect.anything(),
	);
	expect(host.querySelector('[aria-label="Version 1"]')?.textContent).toContain(
		"Ada Later",
	);
	expect(section("How this person and team work").textContent).toContain(
		"Changed by Ada Later",
	);
});

it("keeps the draft and shows the plain reason when an edit is refused", async () => {
	const reason =
		"This looks like it holds a password, key or token. Memory never keeps secrets.";
	api.editCore.mockResolvedValue({
		status: "refused",
		reason,
		memory: memory("Ada prefers short updates.", "Quarterly ledger close."),
	});
	await mount();

	const project = section("This project");
	await click(buttons("Edit", project)[0]);
	await type(project.querySelector("textarea")!, "token=sk-123");
	await click(buttons("Save", project)[0]);

	expect(project.textContent).toContain(`Not saved: ${reason}`);
	expect(project.querySelector("textarea")?.value).toBe("token=sk-123");
});

it("lets a failed note read be retried without refetching its history", async () => {
	api.readNote.mockRejectedValueOnce(new Error("Read failed"));
	api.readNote.mockResolvedValueOnce({
		name: "deploy-steps",
		description: "How we ship",
		content: "Check the release health endpoint.",
		version: 1,
		updatedAt: "2026-12-09T10:00:00.000Z",
	});
	await mount();
	await click(buttons("deploy-steps · How we ship")[0]);

	expect(host.textContent).toContain("This note could not be read.");
	const revisionReads = api.listRevisions.mock.calls.length;
	await click(buttons("Retry")[0]);

	expect(api.readNote).toHaveBeenCalledTimes(2);
	expect(api.readNote).toHaveBeenLastCalledWith(
		{ tediId: TEDI_ID, name: "deploy-steps" },
		expect.anything(),
	);
	expect(api.listRevisions).toHaveBeenCalledTimes(revisionReads);
	expect(host.textContent).toContain("Check the release health endpoint.");
	expect(buttons("Retry")).toHaveLength(0);
});
