import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsShareLink } from "@tedix/api-contract/schemas/os-share-links";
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
}));

const getContext = vi.hoisted(() => vi.fn());
const toastSuccess = vi.hoisted(() => vi.fn());

vi.mock("@/components/kumo/toast", () => ({
	toast: { success: toastSuccess },
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osShares: { shares: sharesApi },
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

function renderControls(
	props: (
		| { outputId: string; currentRevisionId?: string | null }
		| {
				resourceType: "gadget" | "workspace";
				resourceId: string;
				currentRevisionId?: string | null;
		  }
	) & { compact?: boolean; onOpenReview?: () => void } = {
		outputId: OUTPUT_ID,
	},
): HTMLElement {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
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
	// ShareControls is a real Kumo Popover: its panel portals to body so it can
	// escape Canvas and output-preview clipping contexts. Return the composed
	// document surface so behavior assertions cover both trigger and portal.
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

function confirmPending(container: Element) {
	click(container.querySelector("[data-share-pending-confirm]")!);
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
	for (const mock of [
		sharesApi.create,
		sharesApi.list,
		sharesApi.previewRevoke,
		sharesApi.previewChange,
		sharesApi.revoke,
		sharesApi.setDisabled,
		sharesApi.delete,
		sharesApi.update,
		sharesApi.restrict,
		toastSuccess,
		...Object.values(sharesApi.invitees),
	])
		mock.mockReset();
	sharesApi.invitees.list.mockResolvedValue({ items: [] });
});

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

async function openDialog(
	props?: Parameters<typeof renderControls>[0],
): Promise<HTMLElement> {
	const container = renderControls(props);
	click(findButton(container, "Share"));
	await flush();
	return container;
}

describe("ShareControls", () => {
	beforeEach(() => {
		getContext.mockResolvedValue({
			organization: { name: "Acme Fictional" },
			authority: { role: "member", permissions: ["os:author"] },
		});
	});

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
		const button = findButton(container, "Retry");
		expect(button.disabled).toBe(false);

		click(button);
		await flush();
		expect(sharesApi.list).toHaveBeenCalledTimes(2);
		expect(findButton(container, "Retry").disabled).toBe(true);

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
		const button = findButton(section, "Retry");
		expect(button.disabled).toBe(false);

		click(button);
		await flush();
		expect(sharesApi.invitees.list).toHaveBeenCalledTimes(2);
		expect(sharesApi.invitees.list).toHaveBeenLastCalledWith(
			{ shareId: SHARE_ID },
			expect.anything(),
		);
		expect(section.contains(button)).toBe(false);

		retry.resolve({
			items: [{ email: "invitee@example.test", id: "invitee" }],
		});
		await flush();
		expect(section.textContent).toContain("invitee@example.test");
		expect(section.textContent).not.toContain("Couldn't load invited people");
	});

	it("creates a new link for the organization, not anyone with the link, by default", async () => {
		sharesApi.list.mockResolvedValue({ items: [] });
		sharesApi.create.mockResolvedValue({
			share: shareFixture({ access: "organization" }),
			token: TOKEN,
		});
		const container = await openDialog();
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
		sharesApi.invitees.list.mockResolvedValue({ items: [] });
		sharesApi.previewChange.mockResolvedValue(
			impact({
				gains: { ...NOBODY, anyoneWithLink: true },
				remaining: { ...NOBODY, anyoneWithLink: true },
			}),
		);
		const container = await openDialog();
		click(accessOption(container, "Anyone with the link"));
		await flush();
		expect(sharesApi.update).not.toHaveBeenCalled();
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
		sharesApi.invitees.list.mockResolvedValue({ items: [] });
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
		confirmPending(container);
		await flush();
		expect(sharesApi.update).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			access: "organization",
			role: "use",
		});
	});

	it("pins an app link to the version on screen", async () => {
		sharesApi.list.mockResolvedValue({ items: [] });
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
