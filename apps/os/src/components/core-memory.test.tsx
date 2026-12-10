import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { osApi } from "@/lib/api";
import { useCanManageTedis } from "@/lib/tedi-permissions";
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

function memory(people: string, project: string, version = 3) {
	return {
		tediId: TEDI_ID,
		version,
		sections: sections(people, project),
		usedChars: people.length + project.length,
		limitChars: 6000,
		updatedAt: "2026-12-09T10:00:00.000Z",
		notes: [{ name: "deploy-steps", description: "How we ship" }],
	};
}

const version = (
	n: number,
	changedBy: { type: "user" | "tedi" | "reflection"; id: string },
	people: string,
	project: string,
) => ({
	version: n,
	sections: sections(people, project),
	usedChars: people.length + project.length,
	changedBy,
	change: "Edited memory",
	createdAt: `2026-12-0${n}T10:00:00.000Z`,
});

const receipt = (
	n: number,
	review: "pending" | "approved" | "rejected",
	reviewedBy?: string,
) => ({
	revisionId: `rev-${n}`,
	revision: n,
	hash: `h${n}`,
	writtenAt: `2026-12-0${n}T10:00:00.000Z`,
	review,
	...(reviewedBy
		? { reviewedBy, reviewedAt: `2026-12-0${n}T11:00:00.000Z` }
		: {}),
	provenance: {},
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(useCanManageTedis).mockReturnValue(true);
	api.readCore.mockResolvedValue(
		memory("Ada prefers short updates.", "Quarterly ledger close."),
	);
	api.listCoreVersions.mockResolvedValue({
		versions: [
			version(
				3,
				{ type: "user", id: "u-ada" },
				"Ada prefers short updates.",
				"Quarterly ledger close.",
			),
			version(
				2,
				{ type: "tedi", id: TEDI_ID },
				"Ada prefers short updates.",
				"",
			),
			version(
				1,
				{ type: "user", id: "u-ada" },
				"Ada prefers long updates.",
				"",
			),
		],
	});
	api.listRevisions.mockResolvedValue({
		revisions: [
			receipt(3, "pending"),
			receipt(2, "approved", "u-ada"),
			receipt(1, "approved", "u-ada"),
		],
	});
	vi.mocked(osApi.members.listMembers).mockResolvedValue({
		data: [
			{
				descopeUserId: "u-ada",
				userId: null,
				name: "Ada Lovelace",
				email: "ada@example.com",
			},
		],
	} as never);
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

function versionRow(n: number) {
	return host.querySelector<HTMLElement>(`li[aria-label="Version ${n}"]`)!;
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

describe("CoreMemory", () => {
	it("shows a member without update rights the memory read-only", async () => {
		vi.mocked(useCanManageTedis).mockReturnValue(false);
		api.readNote.mockResolvedValueOnce({
			name: "deploy-steps",
			description: "How we ship",
			content: "Check the deployment.",
			version: 2,
			updatedAt: "2026-12-09T10:00:00.000Z",
		});
		await mount();
		await click(buttons("deploy-steps · How we ship")[0]);

		expect(host.textContent).toContain("Ada prefers short updates.");
		expect(host.textContent).toContain("deploy-steps · How we ship");
		expect(host.textContent).toContain("Check the deployment.");
		expect(host.textContent).toContain(
			"Changing it needs the Update tedis permission.",
		);
		for (const label of [
			"Add note",
			"Edit",
			"Approve",
			"Reject",
			"Restore this version",
		])
			expect(buttons(label)).toHaveLength(0);
		expect(host.textContent).not.toContain("Memory history");
		expect(api.listCoreVersions).not.toHaveBeenCalled();
		expect(api.listRevisions).not.toHaveBeenCalled();
	});

	it("adds a note and restores an earlier note revision, refreshing after both actions", async () => {
		let core = memory("Ada prefers short updates.", "Quarterly ledger close.");
		const added = { name: "audit-steps", description: "How we audit" };
		let existing = {
			...core.notes[0]!,
			content: "Ship on Friday.",
			version: 2,
			updatedAt: core.updatedAt,
		};
		let noteRevisions = [receipt(2, "approved"), receipt(1, "approved")];
		api.readCore.mockImplementation(async () => core);
		api.readNote.mockImplementationOnce(async () => existing);
		api.listRevisions.mockImplementation(async ({ name }) => ({
			revisions: name ? noteRevisions : [receipt(3, "pending")],
		}));
		api.writeNote.mockImplementationOnce(async () => {
			core = { ...core, notes: [...core.notes, added] };
			return { status: "saved" };
		});
		api.rollbackRevision.mockImplementationOnce(async () => {
			existing = { ...existing, content: "Ship on Tuesday.", version: 3 };
			api.readNote.mockResolvedValueOnce(existing);
			const restored = { ...receipt(3, "approved"), rolledBackFrom: "rev-1" };
			noteRevisions = [restored, ...noteRevisions];
			return restored;
		});
		await mount();

		await click(buttons("Add note")[0]);
		host.querySelector<HTMLInputElement>('input[name="name"]')!.value =
			added.name;
		host.querySelector<HTMLInputElement>('input[name="description"]')!.value =
			added.description;
		await type(
			host.querySelector('textarea[name="content"]')!,
			"Check the ledger.",
		);
		await click(buttons("Save note")[0]);

		expect(api.writeNote).toHaveBeenCalledWith({
			tediId: TEDI_ID,
			...added,
			content: "Check the ledger.",
		});
		expect(buttons("audit-steps · How we audit")).toHaveLength(1);

		await click(buttons("deploy-steps · How we ship")[0]);
		expect(host.textContent).toContain("Ship on Friday.");
		expect(buttons("Restore revision 2")).toHaveLength(0);
		await click(buttons("Restore revision 1")[0]);

		expect(api.rollbackRevision).toHaveBeenCalledWith({
			tediId: TEDI_ID,
			name: "deploy-steps",
			revisionId: "rev-1",
		});
		expect(host.textContent).toContain("Ship on Tuesday.");
		expect(buttons("Restore revision 2")).toHaveLength(1);
		expect(
			api.listRevisions.mock.calls.filter(
				([input]) => input.tediId === TEDI_ID && input.name === "deploy-steps",
			),
		).toHaveLength(2);
	});

	it("names who last changed each section", async () => {
		await mount();

		expect(section("This project").textContent).toContain(
			"Changed by Ada Lovelace",
		);
		expect(section("How this person and team work").textContent).toContain(
			"Changed by This tedi",
		);
		expect(section("Open threads").textContent).not.toContain("Changed by");
	});

	it("saves an owner's edit to one section as a replacement", async () => {
		api.editCore.mockResolvedValue({
			status: "saved",
			memory: memory("Ada prefers short updates.", "Annual audit."),
		});
		await mount();

		const project = section("This project");
		await click(buttons("Edit", project)[0]);
		await type(project.querySelector("textarea")!, "Annual audit.");
		await click(buttons("Save", project)[0]);

		expect(api.editCore).toHaveBeenCalledWith({
			tediId: TEDI_ID,
			section: "project",
			mode: "replace",
			text: "Annual audit.",
		});
		expect(project.querySelector("textarea")).toBeNull();
		expect(api.readCore).toHaveBeenCalledTimes(2);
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

	it("refuses an edit over the size limit before sending it", async () => {
		await mount();

		const project = section("This project");
		await click(buttons("Edit", project)[0]);
		await type(project.querySelector("textarea")!, "x".repeat(6000));

		expect(project.textContent).toContain(
			"Core memory holds at most 6,000 characters across all sections",
		);
		expect(buttons("Save", project)[0]!.disabled).toBe(true);
		expect(api.editCore).not.toHaveBeenCalled();
	});

	it("approves or rejects a pending version", async () => {
		api.reviewRevision.mockResolvedValue(receipt(3, "approved", "u-ada"));
		await mount();

		expect(host.textContent).toContain("1 to review");
		expect(buttons("Approve", versionRow(2))).toHaveLength(0);
		await click(buttons("Approve", versionRow(3))[0]);
		expect(api.reviewRevision).toHaveBeenCalledWith({
			tediId: TEDI_ID,
			revisionId: "rev-3",
			decision: "approve",
		});

		await click(buttons("Reject", versionRow(3))[0]);
		expect(api.reviewRevision).toHaveBeenLastCalledWith({
			tediId: TEDI_ID,
			revisionId: "rev-3",
			decision: "reject",
		});
	});

	it("restores an earlier version and shows a refusal", async () => {
		api.restoreCoreVersion.mockRejectedValueOnce(
			Object.assign(new Error("Core memory would pass its size limit"), {
				code: "CONFLICT",
			}),
		);
		await mount();

		expect(buttons("Restore this version", versionRow(3))).toHaveLength(0);
		await click(buttons("Restore this version", versionRow(1))[0]);
		expect(api.restoreCoreVersion).toHaveBeenCalledWith({
			tediId: TEDI_ID,
			version: 1,
		});
		expect(versionRow(1).textContent).toContain(
			"Core memory would pass its size limit",
		);

		api.restoreCoreVersion.mockResolvedValueOnce(
			memory("Ada prefers long updates.", "", 4),
		);
		await click(buttons("Restore this version", versionRow(1))[0]);
		expect(api.listCoreVersions).toHaveBeenCalledTimes(2);
	});
});
