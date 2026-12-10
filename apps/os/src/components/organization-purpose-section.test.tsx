import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { OrganizationPurposeSection } from "./organization-purpose-section";

vi.mock("@/lib/api", () => ({
	osApi: {
		organizationPurpose: {
			getActive: vi.fn(),
			listRevisions: vi.fn(),
			createRevision: vi.fn(),
		},
		userSettings: { getContext: vi.fn() },
	},
}));

const orgId = "11111111-1111-4111-8111-111111111111";
const charter = (
	version: number,
	status: "active" | "superseded",
	revisionReason: string,
) => ({
	id: `22222222-2222-4222-8222-22222222222${version}`,
	orgId,
	version,
	status,
	purpose: `Purpose text v${version}`,
	principles: ["Ship small changes"],
	strategicTheses: ["Agents need shared context"],
	nonGoals: ["Replacing people"],
	evidenceRefs: [],
	reviewCadenceDays: 90,
	revisionReason,
	createdByUserId: null,
	createdAt: "2026-03-01T00:00:00.000Z",
	activatedAt: "2026-03-01T00:00:00.000Z",
	supersededAt: status === "superseded" ? "2026-06-01T00:00:00.000Z" : null,
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	vi.resetAllMocks();
});

async function mount() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<OrganizationPurposeSection />
			</QueryClientProvider>,
		),
	);
}

async function settled(marker: string) {
	await vi.waitFor(async () => {
		await act(async () => {});
		expect(host.textContent).toContain(marker);
	});
}

it("shows the active charter and its past revisions with reasons", async () => {
	vi.mocked(osApi.organizationPurpose.getActive).mockResolvedValue({
		charter: charter(3, "active", "Sharpened the thesis"),
	});
	vi.mocked(osApi.organizationPurpose.listRevisions).mockResolvedValue({
		data: [
			charter(3, "active", "Sharpened the thesis"),
			charter(2, "superseded", "Added non-goals"),
			charter(1, "superseded", "First draft"),
		],
	});
	await mount();

	await settled("First draft");
	const text = host.textContent ?? "";
	expect(text).toContain("Purpose text v3");
	expect(text).toContain("Ship small changes");
	expect(text).toContain("Agents need shared context");
	expect(text).toContain("Replacing people");
	expect(text).toContain("reviewed every 90 days");
	const rows = host.querySelectorAll(
		'[aria-label="Past revisions"] [data-slot="setting-row"]',
	);
	expect(rows).toHaveLength(2);
	expect(rows[0]?.textContent).toContain("Version 2");
	expect(rows[0]?.textContent).toContain("Added non-goals");
	expect(rows[1]?.textContent).toContain("Version 1");
	expect(rows[1]?.textContent).toContain("First draft");
});

it("shows an empty-state message when there is no charter", async () => {
	vi.mocked(osApi.organizationPurpose.getActive).mockResolvedValue({
		charter: null,
	});
	await mount();
	await settled("No Purpose Charter");

	expect(host.textContent).toContain("No Purpose Charter has been written");
	expect(osApi.organizationPurpose.listRevisions).not.toHaveBeenCalled();
});

function mockContext(permissions: string[]) {
	vi.mocked(osApi.userSettings.getContext).mockResolvedValue({
		authority: { permissions },
	} as never);
}

function setField(label: string, value: string) {
	const el = document.body.querySelector<
		HTMLInputElement | HTMLTextAreaElement
	>(`[aria-label="${label}"]`);
	if (!el) throw new Error(`No field ${label}`);
	const proto =
		el instanceof HTMLTextAreaElement
			? HTMLTextAreaElement.prototype
			: HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

function button(label: string) {
	return [...document.body.querySelectorAll("button")].find(
		(b) => b.textContent === label,
	);
}

it("hides the revise control without settings-write access", async () => {
	mockContext(["settings:read"]);
	vi.mocked(osApi.organizationPurpose.getActive).mockResolvedValue({
		charter: charter(1, "active", "First draft"),
	});
	vi.mocked(osApi.organizationPurpose.listRevisions).mockResolvedValue({
		data: [charter(1, "active", "First draft")],
	});
	await mount();
	await settled("No earlier revisions");
	expect(button("Revise charter")).toBeUndefined();
});

it("saves a revised charter with a reason", async () => {
	mockContext(["settings:manage"]);
	vi.mocked(osApi.organizationPurpose.getActive).mockResolvedValue({
		charter: charter(1, "active", "First draft"),
	});
	vi.mocked(osApi.organizationPurpose.listRevisions).mockResolvedValue({
		data: [charter(1, "active", "First draft")],
	});
	vi.mocked(osApi.organizationPurpose.createRevision).mockResolvedValue(
		charter(2, "active", "Tightened scope"),
	);
	await mount();
	await vi.waitFor(async () => {
		await act(async () => {});
		expect(button("Revise charter")).toBeDefined();
	});
	await act(async () => button("Revise charter")?.click());
	await act(async () => {
		setField("Purpose", "A sharper purpose for the whole organization.");
		setField("Principles", "Ship small changes\nReview weekly");
		setField("Reason for this revision", "Tightened scope");
	});
	await act(async () => button("Save revision")?.click());
	await vi.waitFor(() =>
		expect(osApi.organizationPurpose.createRevision).toHaveBeenCalledWith(
			expect.objectContaining({
				purpose: "A sharper purpose for the whole organization.",
				principles: ["Ship small changes", "Review weekly"],
				reviewCadenceDays: 90,
				revisionReason: "Tightened scope",
			}),
		),
	);
});
