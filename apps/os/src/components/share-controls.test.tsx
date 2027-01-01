import {
	QueryClient,
	QueryClientProvider,
	QueryObserver,
} from "@tanstack/react-query";
import { activeOutputLibraryQueryOptions } from "@/lib/query-options/workspaces";
import type { OsShareLink } from "@tedix/api-contract/schemas/os-share-links";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const sharesApi = vi.hoisted(() => ({
	create: vi.fn(),
	list: vi.fn(),
	previewRevoke: vi.fn(),
	previewChange: vi.fn(),
	revoke: vi.fn(),
	setDisabled: vi.fn(),
	delete: vi.fn(),
	update: vi.fn(),
	restrict: vi.fn(),
	invitees: { list: vi.fn(), add: vi.fn(), remove: vi.fn() },
	people: { add: vi.fn() },
}));

const getContext = vi.hoisted(() => vi.fn());
const library = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({
	OS_USES_FIXTURES: false,
	osApi: {
		osShares: { shares: sharesApi },
		osCollaborators: { suggestPeople: vi.fn() },
		osWorkspaces: { outputs: { library } },
		userSettings: { getContext },
	},
}));

import { ShareControls } from "./share-controls";
import type { ShareImpact } from "./share-status";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const OUTPUT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SHARE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN = "tok_one-time-plaintext";
const PUBLIC_ID = "AbCdEfGhIjKlMnOpQrStUv";
const SHARE_URL = `https://example.os.tedix.test/s/${PUBLIC_ID}`;
const GADGET_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const REVISION_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function shareFixture(overrides: Partial<OsShareLink> = {}): OsShareLink {
	return {
		id: SHARE_ID,
		publicId: PUBLIC_ID,
		url: SHARE_URL,
		organizationId: "org-1",
		resourceType: "output",
		resourceId: OUTPUT_ID,
		access: "anyone_with_link",
		role: "viewer",
		revisionMode: "living",
		pinnedRevisionId: null,
		note: null,
		policyMaxRole: null,
		policyReason: null,
		policyRestrictedAt: null,
		createdByKind: "user",
		createdById: "user-1",
		createdAt: "2026-08-14T10:00:00.000Z",
		expiresAt: null,
		revokedAt: null,
		disabledAt: null,
		...overrides,
	};
}

const cleanups: Array<() => void> = [];

// Renders ShareControls and opens its dialog. The dialog portals to body,
// so callers query document.body to cover both trigger and panel.
async function openDialog(
	props: ComponentProps<typeof ShareControls> = {
		outputId: OUTPUT_ID,
		outputKind: "document",
	},
	client = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	}),
): Promise<HTMLElement> {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<ShareControls {...props} />
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	click(findButton(document.body, "Share"));
	await flush();
	return document.body;
}

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

const NOBODY = { people: 0, organization: false, anyoneWithLink: false };

function impact(overrides: Partial<ShareImpact> = {}): ShareImpact {
	return {
		loses: NOBODY,
		gains: NOBODY,
		remaining: NOBODY,
		keepThroughWorkspace: 0,
		openNow: 0,
		...overrides,
	};
}

function findButton(container: Element, label: string): HTMLButtonElement {
	const match = [...container.querySelectorAll("button")].find((button) =>
		(button.textContent ?? "").includes(label),
	);
	if (!match) throw new Error(`button not found: ${label}`);
	return match;
}

function accessOption(container: Element, label: string): Element {
	const option = [
		...container.querySelectorAll('[data-share-access] [role="radio"]'),
	].find((node) => node.closest("label")?.textContent?.trim() === label);
	if (!option) throw new Error(`access option not found: ${label}`);
	return option;
}

function click(element: Element) {
	if (!(element instanceof HTMLElement))
		throw new Error("click target missing");
	act(() => {
		element.click();
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	sharesApi.list.mockResolvedValue({ items: [] });
	sharesApi.invitees.list.mockResolvedValue({ items: [] });
	getContext.mockResolvedValue({
		organization: { name: "Acme Fictional" },
		authority: { role: "member", permissions: ["os:author"] },
	});
});

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

describe("ShareControls", () => {
	it.each(["sheet", "document"] as const)(
		"shows the workbook sharing warning only for sheets (%s)",
		async (outputKind) => {
			const container = await openDialog({ outputId: OUTPUT_ID, outputKind });
			expect(
				container
					.querySelector("[data-share-links]")
					?.textContent?.includes("Sharing includes every sheet tab."),
			).toBe(outputKind === "sheet");
		},
	);

	async function enterRecipient(value: string, client?: QueryClient) {
		const container = await openDialog(undefined, client);
		const form = container.querySelector(
			"form[aria-label='Share with a person']",
		)!;
		const input = form.querySelector("input")!;
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		return form;
	}

	it("shares with the chosen colleague as a commenter without creating a wider link", async () => {
		const email = "kai@example.test";
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const libraryOptions = activeOutputLibraryQueryOptions({
			includeMakers: true,
		});
		const file = { output: { id: OUTPUT_ID } };
		library.mockResolvedValue({ items: [file], truncated: false });
		await client.fetchQuery(libraryOptions);
		const stopLibrary = new QueryObserver(client, {
			...libraryOptions,
			staleTime: Infinity,
		}).subscribe(() => {});
		cleanups.push(() => {
			stopLibrary();
			client.clear();
		});

		const { osApi } = await import("@/lib/api");
		vi.mocked(osApi.osCollaborators.suggestPeople).mockResolvedValue({
			people: [
				{ principalKind: "user", userId: "kai", name: "Kai Berg", email },
			],
		});
		sharesApi.people.add.mockImplementation(async () => {
			library.mockResolvedValue({
				items: [{ ...file, shared: true }],
				truncated: false,
			});
			sharesApi.list.mockResolvedValue({
				items: [shareFixture({ access: "invited" })],
			});
			sharesApi.invitees.list.mockResolvedValue({
				items: [
					{
						id: "invitee",
						userId: "kai",
						name: "Kai Berg",
						email,
						fileRole: "comment",
					},
				],
			});
			return { status: "added", shareId: SHARE_ID };
		});
		const form = await enterRecipient("Ka", client);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 250));
		});
		await flush();
		click(findButton(form, "Kai Berg"));
		const recipient = form.querySelector<HTMLInputElement>(
			'input[aria-label="Name or email address"]',
		)!;
		expect(recipient.value).toBe("Kai Berg");
		const note = form.querySelector<HTMLInputElement>(
			'input[aria-label^="Note"]',
		)!;
		expect(note.maxLength).toBe(500);
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(note, "Check the price");
			note.dispatchEvent(new Event("input", { bubbles: true }));
		});
		click(findButton(form, "Can view"));
		await flush();
		click(
			[...document.querySelectorAll('[role="option"]')].find(
				(node) => node.textContent === "Can comment",
			)!,
		);
		await flush();
		click(findButton(form, "Share"));
		await flush();
		expect(sharesApi.people.add).toHaveBeenCalledWith({
			resourceType: "output",
			resourceId: OUTPUT_ID,
			person: email,
			fileRole: "comment",
			note: "Check the price",
		});
		expect(recipient.value).toBe("");
		expect(note.value).toBe("");
		expect(form.textContent).toContain(
			"Shared with Kai Berg. They can comment.",
		);
		expect(client.getQueryData(libraryOptions.queryKey)?.items).toEqual([
			{ ...file, shared: true },
		]);
		expect(sharesApi.create).not.toHaveBeenCalled();
		const summary = [...document.querySelectorAll("h3")].find(
			(node) => node.textContent === "Current link access",
		);
		expect(summary?.nextElementSibling?.textContent).toBe(
			"Only people you invite",
		);
		expect(
			document.querySelector('[aria-label="What Kai Berg can do"]')
				?.textContent,
		).toBe("Can comment");
	});

	it("uses an invite-only link for an outside email", async () => {
		sharesApi.create.mockResolvedValue({
			share: shareFixture({ access: "invited" }),
		});
		const form = await enterRecipient("guest@example.test");
		click(findButton(form, "Share"));
		await flush();
		expect(sharesApi.create).toHaveBeenCalledWith(
			expect.objectContaining({ access: "invited", role: "viewer" }),
		);
		expect(sharesApi.invitees.add).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			email: "guest@example.test",
		});
	});

	it.each([
		["Maya", "Shared by Maya"],
		[null, "Shared from Acme Fictional"],
	])(
		"shows public attribution before publishing: %s",
		async (name, attribution) => {
			sharesApi.list.mockResolvedValue({
				items: [],
				publicFileSenderName: name,
			});
			const container = await openDialog();
			click(accessOption(container, "Anyone with the link"));
			await flush();
			const hint = container.querySelector(
				"[data-share-explainer]",
			)?.textContent;
			expect(hint).toContain(attribution);
			expect(hint).toContain("can’t edit");
			expect(sharesApi.create).not.toHaveBeenCalled();
		},
	);
	it("retries a failed link load and disables Retry until it finishes", async () => {
		const retry = Promise.withResolvers<{ items: OsShareLink[] }>();
		sharesApi.list
			.mockRejectedValueOnce(
				new Error("NetworkError when attempting to fetch resource."),
			)
			.mockReturnValueOnce(retry.promise);
		const container = await openDialog();
		expect(container.textContent).toContain(
			"Can't load the link right now. Try again later.",
		);
		click(findButton(container, "Try again"));
		await flush();
		expect(sharesApi.list).toHaveBeenCalledTimes(2);
		expect(findButton(container, "Try again").disabled).toBe(true);

		retry.resolve({ items: [shareFixture()] });
		await flush();
		expect(container.querySelector("[data-share-link-current]")).not.toBeNull();
		expect(container.textContent).not.toContain("Can't load the link");
	});

	it("shows a short server message for a failed link load", async () => {
		sharesApi.list.mockRejectedValue({
			code: "FORBIDDEN",
			message: "Sharing is disabled.",
		});
		const container = await openDialog();
		expect(container.textContent).toContain("Sharing is disabled.");
		expect(container.textContent).not.toContain("Try again later.");
	});

	it("shows invitees loading, then lets the user retry a failed read", async () => {
		const initial = Promise.withResolvers<never>();
		const retry = Promise.withResolvers<{
			items: { email: string; id: string }[];
		}>();
		sharesApi.list.mockResolvedValue({
			items: [shareFixture({ access: "invited" })],
		});
		sharesApi.invitees.list
			.mockReturnValueOnce(initial.promise)
			.mockReturnValueOnce(retry.promise);
		const container = await openDialog();
		const section = container.querySelector("[data-share-invitees]")!;
		expect(
			section.querySelector(
				'[role="status"][aria-label="Loading invited people"]',
			),
		).not.toBeNull();
		expect(section.textContent).not.toContain("Nobody yet");

		initial.reject(new Error("NetworkError"));
		await flush();
		expect(section.textContent).toContain("Couldn't load invited people");
		expect(section.textContent).not.toContain("Nobody yet");
		const button = findButton(section, "Try again");
		click(button);
		await flush();
		expect(sharesApi.invitees.list).toHaveBeenCalledTimes(2);
		expect(section.contains(button)).toBe(false);

		retry.resolve({
			items: [{ email: "invitee@example.test", id: "invitee" }],
		});
		await flush();
		expect(section.textContent).toContain("invitee@example.test");
		expect(section.textContent).not.toContain("Couldn't load invited people");
	});

	it("creates a new link for the organization, not anyone with the link, by default", async () => {
		sharesApi.create.mockResolvedValue({
			share: shareFixture({ access: "organization" }),
			token: TOKEN,
		});
		const container = await openDialog();
		expect(
			container.querySelector("[data-share-explainer]")?.textContent,
		).toContain("even if they can’t open its workspace");
		click(findButton(container, "Create link"));
		await flush();
		expect(sharesApi.create).toHaveBeenCalledWith({
			resourceType: "output",
			resourceId: OUTPUT_ID,
			role: "viewer",
			access: "organization",
			revisionMode: "living",
		});
	});

	it("says who gains access before widening a link, and can be called off", async () => {
		sharesApi.list.mockResolvedValue({
			items: [shareFixture({ access: "invited" })],
		});
		sharesApi.previewChange.mockResolvedValue(
			impact({ gains: { ...NOBODY, anyoneWithLink: true } }),
		);
		const container = await openDialog();
		click(accessOption(container, "Anyone with the link"));
		await flush();
		expect(container.querySelector("[data-share-pending]")).not.toBeNull();
		click(findButton(container, "Keep as it is"));
		await flush();
		expect(sharesApi.update).not.toHaveBeenCalled();
		expect(container.querySelector("[data-share-pending]")).toBeNull();
	});

	it("drops edit rights before opening an edit link to more people", async () => {
		sharesApi.list.mockResolvedValue({
			items: [
				shareFixture({
					resourceType: "gadget",
					access: "invited",
					role: "edit",
				}),
			],
		});
		sharesApi.previewChange.mockResolvedValue(
			impact({
				loses: { ...NOBODY, people: 1 },
				gains: { ...NOBODY, organization: true },
			}),
		);
		sharesApi.update.mockResolvedValue({
			share: shareFixture({
				resourceType: "gadget",
				access: "organization",
				role: "use",
			}),
			revokedSessionCount: 1,
		});
		const container = await openDialog({
			resourceType: "gadget",
			resourceId: OUTPUT_ID,
		});
		click(accessOption(container, "People in Acme Fictional"));
		await flush();
		click(container.querySelector("[data-share-pending-confirm]")!);
		await flush();
		expect(sharesApi.update).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			access: "organization",
			role: "use",
		});
	});

	it("pins an app link to the version on screen", async () => {
		sharesApi.create.mockResolvedValue({
			share: shareFixture(),
			token: TOKEN,
		});
		const container = await openDialog({
			resourceType: "gadget",
			resourceId: GADGET_ID,
			currentRevisionId: REVISION_ID,
		});
		click(findButton(container, "More options"));
		click(findButton(container, "Build"));
		click(findButton(container, "This version"));
		click(findButton(container, "Create link"));
		await flush();
		expect(sharesApi.create).toHaveBeenCalledWith({
			resourceType: "gadget",
			resourceId: GADGET_ID,
			role: "build",
			access: "organization",
			revisionMode: "pinned",
			pinnedRevisionId: REVISION_ID,
		});
	});
});
