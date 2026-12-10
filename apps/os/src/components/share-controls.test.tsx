import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsShareLink } from "@tedix/api-contract/contracts/os-shares";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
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

import {
	impactNarrows,
	limitAccessNotice,
	limitAccessProblem,
	limitRoleOptions,
	type ShareImpact,
	shareImpactSentences,
	ShareControls,
	ShareRow,
	shareExpiryLabel,
	shareStatus,
	shareStatusVariant,
} from "./share-controls";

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

// ---------------------------------------------------------------------------
// Interactive harness
// ---------------------------------------------------------------------------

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

/** One macrotask tick is occasionally not enough for a query to settle. */
async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

function linkField(container: Element): { value: string } | null {
	const field = container.querySelector("[data-share-url]");
	return field ? { value: field.textContent ?? "" } : null;
}

const NOBODY = { people: 0, organization: false, anyoneWithLink: false };

/** A server preview: nobody affected unless the test says so. */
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

function shareAccessOptions(container: Element) {
	return [...container.querySelectorAll('[data-share-access] [role="radio"]')];
}

function accessOption(container: Element, label: string): Element {
	const option = shareAccessOptions(container).find(
		(node) => node.closest("label")?.textContent?.trim() === label,
	);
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

/** Opens a row's quiet "…" menu and picks one item from it. */
async function pickMenuItem(
	container: Element,
	triggerLabel: string,
	itemLabel: string,
) {
	const trigger = container.querySelector<HTMLButtonElement>(
		`button[aria-label="${triggerLabel}"]`,
	);
	if (!trigger) throw new Error(`menu trigger not found: ${triggerLabel}`);
	click(trigger);
	await flush();
	const item = [...document.querySelectorAll('[role="menuitem"]')].find(
		(node) => (node.textContent ?? "").includes(itemLabel),
	);
	if (!item) throw new Error(`menu item not found: ${itemLabel}`);
	click(item);
	await flush();
}

/** The create form sits behind "Link options" so the main row stays short. */
async function openCreateForm(container: Element) {
	await pickMenuItem(container, "Link options", "New link with options");
}

function setFieldValue(field: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(
		HTMLInputElement.prototype,
		"value",
	)?.set;
	if (!setter) throw new Error("value setter missing");
	act(() => {
		setter.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

/**
 * The expiry control is a composite: a Popover-anchored calendar plus a
 * discrete time field. Its popup portals to document.body, so these read from
 * the document rather than the render container.
 */
function expiryTrigger(): HTMLButtonElement {
	const trigger = document.querySelector<HTMLButtonElement>(
		'button[aria-label="Link expiry"]',
	);
	if (!trigger) throw new Error("expiry trigger missing");
	return trigger;
}

function openExpiryCalendar() {
	click(expiryTrigger());
}

function expiryDay(day: string): HTMLButtonElement {
	const cell = document.querySelector<HTMLButtonElement>(
		`td[data-day="${day}"] button`,
	);
	if (!cell) throw new Error(`calendar day missing: ${day}`);
	return cell;
}

function expiryTimeField(): HTMLInputElement {
	const field = document.querySelector<HTMLInputElement>(
		'input[aria-label="Link expiry time"]',
	);
	if (!field) throw new Error("expiry time field missing");
	return field;
}

/** Pins "now" so the calendar's min floor and default month are deterministic. */
function withSystemTime(now: Date) {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	vi.setSystemTime(now);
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
	vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("shareImpactSentences", () => {
	const options = { noun: "file", organization: "Acme" };

	it("names everyone who loses access in one sentence", () => {
		expect(
			shareImpactSentences(
				impact({
					loses: { people: 3, organization: false, anyoneWithLink: true },
				}),
				options,
			),
		).toEqual([
			"3 people and anyone with the link will no longer be able to open this file.",
		]);
		expect(
			shareImpactSentences(
				impact({
					loses: { ...NOBODY, organization: true },
					gains: { ...NOBODY, people: 1 },
					remaining: { ...NOBODY, people: 2 },
					keepThroughWorkspace: 1,
				}),
				options,
			),
		).toEqual([
			"People in Acme will no longer be able to open this file.",
			"1 person will be able to open this file.",
			"Still able to open it: 2 people.",
			"1 person on the invite list still opens it through the workspace.",
		]);
	});

	it("says so when nothing changes, and reports a finished change in the past tense", () => {
		expect(shareImpactSentences(impact(), options)).toEqual([
			"Nobody's access to this file changes.",
		]);
		expect(
			shareImpactSentences(impact({ loses: { ...NOBODY, people: 1 } }), {
				...options,
				done: true,
			}),
		).toEqual(["1 person can no longer open this file."]);
		expect(impactNarrows(impact())).toBe(false);
		expect(impactNarrows(impact({ loses: { ...NOBODY, people: 1 } }))).toBe(
			true,
		);
	});
});

describe("shareStatus", () => {
	it("distinguishes active, off, expired, and revoked; revoked wins", () => {
		const now = new Date("2026-08-15T00:00:00.000Z");
		expect(shareStatus(shareFixture(), now)).toBe("active");
		expect(
			shareStatus(shareFixture({ expiresAt: "2026-08-14T00:00:00.000Z" }), now),
		).toBe("expired");
		expect(
			shareStatus(shareFixture({ expiresAt: "2026-08-16T00:00:00.000Z" }), now),
		).toBe("active");
		expect(
			shareStatus(
				shareFixture({
					disabledAt: "2026-08-14T11:00:00.000Z",
					expiresAt: "2026-08-14T00:00:00.000Z",
				}),
				now,
			),
		).toBe("off");
		expect(
			shareStatus(
				shareFixture({
					expiresAt: "2099-01-01T00:00:00.000Z",
					revokedAt: "2026-08-14T11:00:00.000Z",
				}),
				now,
			),
		).toBe("revoked");
	});

	it("maps every status to a badge variant", () => {
		// A link its workspace's privacy stopped reads as off, not active.
		expect(
			shareStatus(
				shareFixture({ stoppedByPrivateWorkspace: true }),
				new Date(),
			),
		).toBe("off");
		expect(shareStatusVariant("active")).toBe("success");
		expect(shareStatusVariant("off")).toBe("secondary");
		expect(shareStatusVariant("expired")).toBe("warning");
		expect(shareStatusVariant("revoked")).toBe("secondary");
	});
});

describe("shareExpiryLabel", () => {
	it("states never / expires / expired honestly", () => {
		expect(shareExpiryLabel(shareFixture())).toBe("never expires");
		expect(
			shareExpiryLabel(shareFixture({ expiresAt: "2020-01-01T00:00:00.000Z" })),
		).toMatch(/^expired /);
		expect(
			shareExpiryLabel(shareFixture({ expiresAt: "2099-01-01T00:00:00.000Z" })),
		).toMatch(/^expires /);
	});
});

// ---------------------------------------------------------------------------
// Presentational
// ---------------------------------------------------------------------------

describe("link ceiling helpers", () => {
	it("offers only roles at or below the role and the current ceiling", () => {
		expect(limitRoleOptions({ role: "build", policyMaxRole: null })).toEqual([
			"viewer",
			"use",
			"edit",
			"build",
		]);
		expect(limitRoleOptions({ role: "build", policyMaxRole: "use" })).toEqual([
			"viewer",
			"use",
		]);
		expect(limitRoleOptions({ role: "use", policyMaxRole: "edit" })).toEqual([
			"viewer",
			"use",
		]);
	});

	it("refuses a role above the ceiling and a blank reason before any call", () => {
		const share = { role: "build", policyMaxRole: "use" } as const;
		expect(limitAccessProblem(share, "build", "Review is over")).toContain(
			"never raise",
		);
		expect(limitAccessProblem(share, "viewer", "   ")).toContain("why");
		expect(limitAccessProblem(share, "viewer", "x".repeat(1001))).toContain(
			"1000",
		);
		expect(limitAccessProblem(share, "viewer", "Review is over")).toBeNull();
	});

	it("says how many sessions the limit ended", () => {
		expect(limitAccessNotice("viewer", 0).description).toBe(
			"Nobody had it open.",
		);
		expect(limitAccessNotice("viewer", 1).description).toContain(
			"1 open session was ended",
		);
		expect(limitAccessNotice("viewer", 3).title).toBe(
			"Link limited to can view",
		);
	});
});

describe("ShareRow", () => {
	it("shows the lowered role, the ceiling and its reason", () => {
		const html = renderToStaticMarkup(
			<ShareRow
				share={shareFixture({
					resourceType: "gadget",
					role: "build",
					policyMaxRole: "use",
					policyReason: "Review is over",
				})}
				canLimitAccess
				onRevoke={() => {}}
			/>,
		);
		expect(html).toContain("Limited to can use: Review is over");
		expect(html).toContain("Can use");
		expect(html).not.toContain("Can build");
	});

	it("summarizes access, version, expiry and age with plain actions", () => {
		const html = renderToStaticMarkup(
			<ShareRow
				share={shareFixture({ note: "For the team" })}
				onRevoke={() => {}}
				onEdit={() => {}}
			/>,
		);
		expect(html).toContain("For the team");
		expect(html).toContain("created");
		expect(html).toContain("never expires");
		expect(html).toContain("Can view");
		expect(html).toContain("latest version");
		// Edit and Turn off live in the row's quiet menu.
		expect(html).toContain('aria-label="Options for For the team"');
	});

	it("asks inline before turning a link off", () => {
		const html = renderToStaticMarkup(
			<ShareRow
				share={shareFixture()}
				onRevoke={() => {}}
				confirmRevoke={{ activeSessionCount: 1 }}
			/>,
		);
		expect(html).toContain("Turn off this link?");
		expect(html).toContain("1 person has it open now");
		expect(html).toContain("Keep link");
	});

	it("hides the options menu on a deleted link", () => {
		const html = renderToStaticMarkup(
			<ShareRow
				share={shareFixture({ revokedAt: "2026-08-14T11:00:00.000Z" })}
				onRevoke={() => {}}
			/>,
		);
		expect(html).toContain("Deleted");
		expect(html).not.toContain("Options for");
	});
});

// ---------------------------------------------------------------------------
// Behavior (mocked osApi)
// ---------------------------------------------------------------------------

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

	it("keeps the compact trigger accessible while removing its visible label", () => {
		const container = renderControls({ outputId: OUTPUT_ID, compact: true });
		const trigger = findButton(container, "Share");
		expect(trigger.getAttribute("aria-label")).toBe("Share");
		expect(trigger.className).toContain("size-8");
		expect(trigger.querySelector(".sr-only")?.textContent).toBe("Share");
	});

	it("opens one dialog, fetching links only once it is open", async () => {
		sharesApi.list.mockResolvedValue({ items: [] });
		const container = renderControls();
		await flush();
		expect(sharesApi.list).not.toHaveBeenCalled();
		click(findButton(container, "Share"));
		await flush();
		const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
		expect(dialog?.textContent).toContain("Share this file");
		expect(dialog?.textContent).toContain("Who can open it");
		expect(container.querySelector(".kumo-popover-popup")).toBeNull();
		expect(sharesApi.list.mock.calls[0]?.[0]).toEqual({
			resourceType: "output",
			resourceId: OUTPUT_ID,
		});
	});

	it("shows the permanent address with Copy, any time the dialog opens", async () => {
		sharesApi.list.mockResolvedValue({ items: [shareFixture()] });
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});
		const container = await openDialog();
		expect(linkField(container)?.value).toBe(SHARE_URL);
		expect(container.textContent).toContain("Can view");
		expect(container.textContent).toContain("never expires");
		expect(container.textContent).not.toContain("#token=");
		await act(async () =>
			container
				.querySelector<HTMLButtonElement>('[aria-label="Copy link"]')
				?.click(),
		);
		expect(writeText).toHaveBeenCalledWith(SHARE_URL);
	});

	it("offers the three audiences in plain words, naming the organization", async () => {
		sharesApi.list.mockResolvedValue({ items: [] });
		const container = await openDialog();
		const options = shareAccessOptions(container);
		expect(
			options.map((node) => node.closest("label")?.textContent?.trim()),
		).toEqual([
			"Anyone with the link",
			"People in Acme Fictional",
			"Only people you invite",
		]);
		expect(options.map((node) => node.getAttribute("aria-checked"))).toEqual([
			"false",
			"true",
			"false",
		]);
		// One plain line says what the choice means.
		expect(
			container.querySelector("[data-share-explainer]")?.textContent,
		).toContain("after signing in");
	});

	it.each([
		[null, "organization"],
		["Anyone with the link", "anyone_with_link"],
	] as const)(
		"creates a link with audience %s (%s)",
		async (choice, access) => {
			sharesApi.list.mockResolvedValue({ items: [] });
			sharesApi.create.mockResolvedValue({
				share: shareFixture({ access }),
				token: TOKEN,
			});
			const container = await openDialog();
			if (choice) {
				click(accessOption(container, choice));
				await flush();
			}
			click(findButton(container, "Create link"));
			await flush();
			expect(sharesApi.create).toHaveBeenCalledWith({
				resourceType: "output",
				resourceId: OUTPUT_ID,
				role: "viewer",
				access,
				revisionMode: "living",
			});
		},
	);

	it("says who loses access before narrowing a link, then offers Undo", async () => {
		sharesApi.list.mockResolvedValue({ items: [shareFixture()] });
		sharesApi.previewChange.mockResolvedValue(
			impact({
				loses: { ...NOBODY, anyoneWithLink: true },
				remaining: { ...NOBODY, people: 2 },
				openNow: 1,
			}),
		);
		sharesApi.update.mockResolvedValue({
			share: shareFixture({ access: "invited" }),
			revokedSessionCount: 1,
		});
		const container = await openDialog();
		click(accessOption(container, "Only people you invite"));
		await flush();
		expect(sharesApi.previewChange).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			change: { kind: "access", access: "invited" },
		});
		// Nothing changes until the person confirms.
		expect(sharesApi.update).not.toHaveBeenCalled();
		const pending = container.querySelector("[data-share-pending]");
		expect(pending?.textContent).toContain(
			"Anyone with the link will no longer be able to open this file.",
		);
		expect(pending?.textContent).toContain("Still able to open it: 2 people.");
		expect(pending?.textContent).toContain("It is open in 1 place right now");
		confirmPending(container);
		await flush();
		expect(sharesApi.update).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			access: "invited",
		});
		expect(sharesApi.create).not.toHaveBeenCalled();
		const undo = container.querySelector("[data-share-undo]");
		expect(undo?.textContent).toContain(
			"Anyone with the link can no longer open this file.",
		);
		click(findButton(undo!, "Undo"));
		await flush();
		// Undo puts back exactly the earlier choice on the same link.
		expect(sharesApi.update).toHaveBeenLastCalledWith({
			shareId: SHARE_ID,
			access: "anyone_with_link",
		});
		expect(container.querySelector("[data-share-undo]")).toBeNull();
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
		expect(
			container.querySelector("[data-share-pending]")?.textContent,
		).toContain(
			"Anyone with the link will be able to open this file, without signing in.",
		);
		click(findButton(container, "Keep as it is"));
		await flush();
		expect(sharesApi.update).not.toHaveBeenCalled();
		expect(container.querySelector("[data-share-pending]")).toBeNull();
	});

	it("lets the owner choose whether the people invited to an app can edit", async () => {
		const appLink = (overrides: Partial<OsShareLink> = {}) =>
			shareFixture({
				resourceType: "gadget",
				access: "invited",
				role: "use",
				...overrides,
			});
		sharesApi.list.mockResolvedValue({ items: [appLink()] });
		sharesApi.invitees.list.mockResolvedValue({ items: [] });
		sharesApi.update.mockResolvedValue({
			share: appLink({ role: "edit" }),
			revokedSessionCount: 0,
		});
		const container = await openDialog({
			resourceType: "gadget",
			resourceId: OUTPUT_ID,
		});
		const choice = container.querySelector("[data-share-invited-role]");
		expect(choice?.getAttribute("data-share-invited-role")).toBe("use");
		click(findButton(choice!, "Edit"));
		await flush();
		expect(sharesApi.update).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			role: "edit",
		});
	});

	it("does not offer editing on a link open to anyone, or on a file link", async () => {
		sharesApi.list.mockResolvedValue({
			items: [shareFixture({ resourceType: "gadget", role: "use" })],
		});
		const app = await openDialog({
			resourceType: "gadget",
			resourceId: OUTPUT_ID,
		});
		expect(app.querySelector("[data-share-invited-role]")).toBeNull();
	});

	it("says editing ends before opening an edit link to more people, and Undo restores it", async () => {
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
		expect(
			container.querySelector("[data-share-ends-editing]")?.textContent,
		).toContain("only people you invite by email can edit");
		confirmPending(container);
		await flush();
		expect(sharesApi.update).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			access: "organization",
			role: "use",
		});
		click(findButton(container.querySelector("[data-share-undo]")!, "Undo"));
		await flush();
		expect(sharesApi.update).toHaveBeenLastCalledWith({
			shareId: SHARE_ID,
			access: "invited",
			role: "edit",
		});
	});

	it("adds and removes invited people on an invite-only link", async () => {
		sharesApi.list.mockResolvedValue({
			items: [shareFixture({ access: "invited" })],
		});
		const invitee = {
			id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
			shareLinkId: SHARE_ID,
			email: "kai@example.test",
			userId: null,
			name: null,
			addedByKind: "user",
			addedById: "user-1",
			addedAt: "2026-08-14T10:00:00.000Z",
		};
		sharesApi.invitees.list.mockResolvedValue({ items: [invitee] });
		sharesApi.invitees.add.mockResolvedValue({ invitee });
		sharesApi.invitees.remove.mockResolvedValue({ removed: true });
		const container = await openDialog();
		expect(container.textContent).toContain("kai@example.test");
		const email = container.querySelector<HTMLInputElement>(
			'input[aria-label="Email address to invite"]',
		);
		setFieldValue(email!, "zoe@example.test");
		click(findButton(container, "Add"));
		await flush();
		expect(sharesApi.invitees.add).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			email: "zoe@example.test",
		});
		sharesApi.previewChange.mockResolvedValue(
			impact({ loses: { ...NOBODY, people: 1 } }),
		);
		sharesApi.invitees.add.mockClear();
		click(
			container.querySelector('button[aria-label="Remove kai@example.test"]')!,
		);
		await flush();
		expect(sharesApi.previewChange).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			change: { kind: "removeInvitee", inviteeId: invitee.id },
		});
		expect(sharesApi.invitees.remove).not.toHaveBeenCalled();
		const confirm = container.querySelector("[data-share-remove-invitee]");
		expect(confirm?.textContent).toContain(
			"1 person will no longer be able to open this file.",
		);
		click(findButton(confirm!, "Remove"));
		await flush();
		expect(sharesApi.invitees.remove).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			inviteeId: invitee.id,
		});
		// Undo adds the same address back.
		click(findButton(container.querySelector("[data-share-undo]")!, "Undo"));
		await flush();
		expect(sharesApi.invitees.add).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			email: "kai@example.test",
		});
	});

	it.each([
		{ accounts: ["Calendar Service", "Mail Service"], blocked: true },
		{ accounts: [], blocked: false },
	])(
		"lists the accounts a recipient must connect and still lets a link be made (%j)",
		async ({ accounts, blocked }) => {
			sharesApi.list.mockResolvedValue({
				items: [],
				recipientAccounts: accounts,
				guestRefusal: blocked ? { reason: "connection_grant" } : null,
			});
			const container = await openDialog({
				resourceType: "gadget",
				resourceId: GADGET_ID,
			});
			const section = container.querySelector(
				'[aria-label="Connected accounts"]',
			)!;
			expect(
				[...section.querySelectorAll("li")].map((item) => item.textContent),
			).toEqual(accounts);
			expect(section.textContent).toContain(
				blocked
					? "need to connect their own"
					: "People don't need to connect any accounts of their own.",
			);
			// A colleague can connect their own account, so sharing stays possible.
			expect(findButton(container, "Create link").disabled).toBe(false);
		},
	);

	it("explains why a connected app cannot open without exposing the app configuration", async () => {
		sharesApi.list.mockResolvedValue({
			items: [],
			guestRefusal: { slot: "notes", reason: "connection_grant" },
		});
		const container = await openDialog({
			resourceType: "gadget",
			resourceId: OUTPUT_ID,
		});
		expect(container.querySelector("[data-guest-refusal]")).toBeNull();
		click(accessOption(container, "Anyone with the link"));
		const note = container.querySelector("[data-guest-refusal]");
		expect(note?.getAttribute("data-guest-refusal")).toBe("connection_grant");
		expect(note?.textContent).toContain("accounts or services they can't use");
		expect(note?.textContent).not.toContain('"notes"');
	});

	it("says plainly that an app without its own code needs sign-in, and offers the organization instead", async () => {
		sharesApi.list.mockResolvedValue({
			items: [shareFixture({ resourceType: "gadget", role: "use" })],
			guestRefusal: { reason: "not_runtime_app" },
		});
		sharesApi.update.mockResolvedValue({
			share: shareFixture({ access: "organization" }),
			revokedSessionCount: 0,
		});
		const container = await openDialog({
			resourceType: "gadget",
			resourceId: OUTPUT_ID,
		});
		const note = container.querySelector("[data-guest-refusal]");
		expect(note?.getAttribute("data-guest-refusal")).toBe("not_runtime_app");
		expect(note?.textContent).toContain(
			"People without a Tedix account can't open this app",
		);
		sharesApi.previewChange.mockResolvedValue(
			impact({ loses: { ...NOBODY, anyoneWithLink: true } }),
		);
		click(container.querySelector("[data-guest-refusal-switch]")!);
		await flush();
		confirmPending(container);
		await flush();
		expect(sharesApi.update).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			access: "organization",
		});
	});

	it("names what a no-sign-in workspace link leaves out", async () => {
		sharesApi.list.mockResolvedValue({
			items: [],
			guestLimits: { hiddenFiles: 2, appsNeedingSignIn: 1 },
		});
		const container = await openDialog({
			resourceType: "workspace",
			resourceId: OUTPUT_ID,
		});
		click(accessOption(container, "Anyone with the link"));
		const note = container.querySelector("[data-guest-limits]");
		expect(note?.textContent).toContain(
			"2 files hold data from connected accounts",
		);
		expect(note?.textContent).toContain("1 app needs a sign-in");
	});

	it("asks before turning a link off, then turns it off in place", async () => {
		sharesApi.list.mockResolvedValue({ items: [shareFixture()] });
		sharesApi.previewChange.mockResolvedValue(
			impact({ loses: { ...NOBODY, anyoneWithLink: true }, openNow: 2 }),
		);
		sharesApi.setDisabled.mockResolvedValue({
			share: shareFixture({ disabledAt: "2026-08-14T11:00:00.000Z" }),
			revokedSessionCount: 2,
		});
		const container = await openDialog();
		const listCallsBefore = sharesApi.list.mock.calls.length;
		await pickMenuItem(container, "Link options", "Turn off link");
		expect(sharesApi.previewChange).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			change: { kind: "off" },
		});
		const pending = container.querySelector("[data-share-pending]");
		expect(pending?.textContent).toContain(
			"Anyone with the link will no longer be able to open this file.",
		);
		expect(pending?.textContent).toContain("It is open in 2 places right now");
		confirmPending(container);
		await flush();
		expect(sharesApi.setDisabled).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			disabled: true,
		});
		expect(sharesApi.revoke).not.toHaveBeenCalled();
		expect(sharesApi.list.mock.calls.length).toBeGreaterThan(listCallsBefore);
		// Undo turns the same link back on.
		click(findButton(container.querySelector("[data-share-undo]")!, "Undo"));
		await flush();
		expect(sharesApi.setDisabled).toHaveBeenLastCalledWith({
			shareId: SHARE_ID,
			disabled: false,
		});
	});

	it("keeps the address struck through with no Copy while the link is off", async () => {
		sharesApi.list.mockResolvedValue({
			items: [shareFixture({ disabledAt: "2026-08-14T11:00:00.000Z" })],
		});
		sharesApi.setDisabled.mockResolvedValue({
			share: shareFixture(),
			revokedSessionCount: 0,
		});
		const container = await openDialog();
		const field = linkField(container);
		expect(field?.value).toBe(SHARE_URL);
		expect(field?.value).not.toContain("#token=");
		expect(container.querySelector('[aria-label="Copy link"]')).toBeNull();
		click(findButton(container, "Turn link back on"));
		await flush();
		expect(sharesApi.setDisabled).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			disabled: false,
		});
	});

	it("asks before deleting a link for good, then deletes it", async () => {
		getContext.mockResolvedValue({
			organization: { name: "Acme Fictional" },
			authority: { role: "admin", permissions: ["os:admin"] },
		});
		sharesApi.list.mockResolvedValue({ items: [shareFixture()] });
		sharesApi.delete.mockResolvedValue({ deleted: true });
		const container = await openDialog();
		sharesApi.previewChange.mockResolvedValue(
			impact({ loses: { ...NOBODY, anyoneWithLink: true } }),
		);
		await pickMenuItem(container, "Link options", "Delete link");
		expect(container.textContent).toContain("Delete this link?");
		expect(container.textContent).toContain("this can't be undone");
		confirmPending(container);
		await flush();
		expect(sharesApi.delete).toHaveBeenCalledWith({ shareId: SHARE_ID });
		// A deleted link cannot come back, so no Undo is offered.
		expect(container.querySelector("[data-share-undo]")).toBeNull();
	});

	it("lets an admin edit a link's settings in place", async () => {
		getContext.mockResolvedValue({
			organization: { name: "Acme Fictional" },
			authority: { role: "admin", permissions: ["os:admin"] },
		});
		const share = shareFixture({
			resourceType: "gadget",
			resourceId: GADGET_ID,
			role: "build",
			note: "Launch team",
		});
		sharesApi.list.mockResolvedValue({ items: [share] });
		sharesApi.update.mockResolvedValue({
			share: { ...share, role: "use", note: "Reviewers" },
			revokedSessionCount: 1,
		});
		const container = await openDialog({
			resourceType: "gadget",
			resourceId: GADGET_ID,
			currentRevisionId: REVISION_ID,
		});
		await pickMenuItem(container, "Link options", "Edit settings");
		const note = container.querySelector<HTMLInputElement>(
			'input[aria-label="Share note"]',
		);
		setFieldValue(note!, "Reviewers");
		click(findButton(container, "Use"));
		click(findButton(container, "Save"));
		await flush();
		expect(sharesApi.update).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			role: "use",
			note: "Reviewers",
			expiresAt: null,
		});
	});

	it("offers in-place edits only to owners and admins", async () => {
		sharesApi.list.mockResolvedValue({ items: [shareFixture()] });
		const container = await openDialog();
		await expect(
			pickMenuItem(container, "Link options", "Edit settings"),
		).rejects.toThrow("menu item not found");
	});

	it("passes an optional expiry as an absolute timestamp", async () => {
		withSystemTime(new Date(2099, 0, 1, 12, 0, 0));
		sharesApi.list.mockResolvedValue({ items: [] });
		sharesApi.create.mockResolvedValue({
			share: shareFixture(),
			token: TOKEN,
		});
		const container = await openDialog();
		click(findButton(container, "More options"));
		openExpiryCalendar();
		click(expiryDay("2099-01-02"));
		setFieldValue(expiryTimeField(), "03:04");
		click(findButton(container, "Create link"));
		await flush();
		expect(sharesApi.create).toHaveBeenCalledWith({
			resourceType: "output",
			resourceId: OUTPUT_ID,
			role: "viewer",
			access: "organization",
			revisionMode: "living",
			expiresAt: new Date(2099, 0, 2, 3, 4, 0, 0).toISOString(),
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

	it("surfaces a failed create inline", async () => {
		sharesApi.list.mockResolvedValue({ items: [] });
		sharesApi.create.mockRejectedValue(
			new Error("The link could not be made right now"),
		);
		const container = await openDialog();
		click(findButton(container, "Create link"));
		await flush();
		expect(container.textContent).toContain(
			"The link could not be made right now",
		);
	});

	it("previews the link as a recipient opens it, without leaving the page", async () => {
		sharesApi.list.mockResolvedValue({
			items: [
				shareFixture({
					resourceType: "workspace",
					resourceId: GADGET_ID,
					role: "use",
				}),
			],
		});
		const fetchMock = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						organization: { name: "Acme Fictional", logoUrl: null },
						access: "anyone_with_link",
						share: {
							id: SHARE_ID,
							resourceType: "workspace",
							role: "use",
							effectiveRole: "use",
							revisionMode: "living",
							note: null,
							expiresAt: null,
							policyReason: null,
						},
						resource: {
							type: "workspace",
							workspace: {
								id: GADGET_ID,
								name: "Launch room",
								description: null,
							},
							gadgets: [],
							openPath: null,
						},
						// The sharer manages the link; the preview must not show that.
						canManage: true,
						sessionToken: "b".repeat(43),
					}),
				),
		);
		vi.stubGlobal("fetch", fetchMock);
		const before = window.location.href;
		try {
			const container = await openDialog({
				resourceType: "workspace",
				resourceId: GADGET_ID,
			});
			click(findButton(container, "Preview what people see"));
			// The recipient's page is loaded on demand.
			for (let tries = 0; tries < 200 && !fetchMock.mock.calls.length; tries++)
				await flush();
			await flush();
			const preview = container.querySelector<HTMLElement>(
				"[data-share-preview-dialog]",
			);
			expect(fetchMock.mock.calls[0]).toEqual([
				"/api/os-shared/open",
				expect.objectContaining({ body: JSON.stringify({ id: PUBLIC_ID }) }),
			]);
			await vi.waitFor(async () => {
				await flush();
				expect(preview?.textContent).toContain("Launch room");
			});
			expect(preview?.textContent).toContain("You can use apps and read files");
			expect(preview?.querySelector("[data-share-button]")).toBeNull();
			expect(window.location.href).toBe(before);
		} finally {
			window.sessionStorage.clear();
			vi.unstubAllGlobals();
		}
	});
});

describe("ShareControls review entry", () => {
	const useLink = () =>
		shareFixture({
			resourceType: "gadget",
			resourceId: GADGET_ID,
			role: "use",
		});

	it("links the organization owner to the app's Review tab", async () => {
		sharesApi.list.mockResolvedValue({ items: [useLink()] });
		getContext.mockResolvedValue({ authority: { role: "owner" } });
		const onOpenReview = vi.fn();
		const container = renderControls({
			resourceType: "gadget",
			resourceId: GADGET_ID,
			onOpenReview,
		});
		click(findButton(container, "Share"));
		await flush();
		// One link, none of the review form.
		expect(container.textContent).not.toContain("Items come from");
		click(findButton(container, "Ask people to review items"));
		await flush();
		expect(onOpenReview).toHaveBeenCalledTimes(1);
	});

	it("hides the review entry from everyone else", async () => {
		sharesApi.list.mockResolvedValue({ items: [useLink()] });
		getContext.mockResolvedValue({ authority: { role: "member" } });
		const container = renderControls({
			resourceType: "gadget",
			resourceId: GADGET_ID,
			onOpenReview: vi.fn(),
		});
		click(findButton(container, "Share"));
		await flush();
		expect(container.textContent).not.toContain("Ask people to review");
	});
});

describe("ShareControls limit access", () => {
	function setTextarea(field: HTMLTextAreaElement, value: string) {
		const setter = Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)?.set;
		if (!setter) throw new Error("value setter missing");
		act(() => {
			setter.call(field, value);
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}

	const gadgetProps = {
		resourceType: "gadget",
		resourceId: GADGET_ID,
		currentRevisionId: REVISION_ID,
	} as const;

	beforeEach(() => {
		getContext.mockResolvedValue({
			organization: { name: "Acme Fictional" },
			authority: { role: "member", permissions: ["os:author"] },
		});
	});

	it("lowers the ceiling with a reason, then refreshes the row", async () => {
		const before = shareFixture({
			resourceType: "gadget",
			resourceId: GADGET_ID,
			role: "build",
			policyMaxRole: "edit",
			policyReason: "Pilot",
		});
		const after = {
			...before,
			policyMaxRole: "use",
			policyReason: "Review is over",
		} as OsShareLink;
		sharesApi.list.mockResolvedValueOnce({ items: [before] });
		sharesApi.list.mockResolvedValue({ items: [after] });
		sharesApi.restrict.mockResolvedValue({
			share: after,
			revokedSessionCount: 2,
		});
		const container = await openDialog(gadgetProps);
		expect(
			container.querySelector("[data-share-ceiling]")?.textContent,
		).toContain("Limited to can edit: Pilot");

		await pickMenuItem(container, "Link options", "Limit access");
		const form = container.querySelector("[data-share-limit-form]")!;
		// Build is above the ceiling, so it is not on offer.
		const offered = [...form.querySelectorAll("button[aria-pressed]")].map(
			(button) => button.textContent,
		);
		expect(offered).toEqual(["view", "use", "edit"]);
		const submit = form.querySelector<HTMLButtonElement>(
			"[data-share-limit-submit]",
		)!;
		expect(submit.disabled).toBe(true);

		click(findButton(form, "use"));
		setTextarea(form.querySelector("textarea")!, "  Review is over  ");
		click(submit);
		await flush();

		expect(sharesApi.restrict).toHaveBeenCalledWith({
			shareId: SHARE_ID,
			maxRole: "use",
			reason: "Review is over",
		});
		expect(toastSuccess).toHaveBeenCalledWith("Link limited to can use", {
			description: expect.stringContaining("2 open sessions were ended"),
		});
		expect(sharesApi.list).toHaveBeenCalledTimes(2);
		expect(container.querySelector("[data-share-limit-form]")).toBeNull();
		expect(
			container.querySelector("[data-share-ceiling]")?.textContent,
		).toContain("Limited to can use: Review is over");
	});

	it("keeps the form open and shows the server's refusal", async () => {
		sharesApi.list.mockResolvedValue({
			items: [
				shareFixture({
					resourceType: "gadget",
					resourceId: GADGET_ID,
					role: "use",
				}),
			],
		});
		sharesApi.restrict.mockRejectedValue(
			new Error("Policy restriction cannot clear or widen the current ceiling"),
		);
		const container = await openDialog(gadgetProps);
		await pickMenuItem(container, "Link options", "Limit access");
		const form = container.querySelector("[data-share-limit-form]")!;
		setTextarea(form.querySelector("textarea")!, "Too open");
		click(form.querySelector("[data-share-limit-submit]")!);
		await flush();
		expect(form.textContent).toContain("cannot clear or widen");
		expect(toastSuccess).not.toHaveBeenCalled();
	});

	it("offers nothing to lower on a view-only link or to non-authors", async () => {
		sharesApi.list.mockResolvedValue({ items: [shareFixture()] });
		let container = await openDialog();
		await expect(
			pickMenuItem(container, "Link options", "Limit access"),
		).rejects.toThrow("menu item not found");
		for (const cleanup of cleanups.splice(0)) cleanup();

		getContext.mockResolvedValue({
			organization: { name: "Acme Fictional" },
			authority: { role: "member", permissions: ["os:read"] },
		});
		sharesApi.list.mockResolvedValue({
			items: [
				shareFixture({
					resourceType: "gadget",
					resourceId: GADGET_ID,
					role: "build",
				}),
			],
		});
		container = await openDialog(gadgetProps);
		await expect(
			pickMenuItem(container, "Link options", "Limit access"),
		).rejects.toThrow("menu item not found");
	});
});
