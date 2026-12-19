import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ActivityFeedItemSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { FeedCard } from "./focus-feed-card";
import { FocusRow } from "./focus-feed-row";

vi.mock("./feed-outcome-preview", () => ({ FeedOutcomePreview: () => null }));
vi.mock("@/lib/api", () => ({ osApi: {} }));

const items = ["event:a", "eventa"].map((id, index) => ({
	...ActivityFeedItemSchema.parse({
		id,
		actor: "Cedar",
		sentence: `Update ${index + 1}`,
		source: `/work/${index}`,
		projectId: null,
		workItemId: null,
		tediId: null,
		kind: "signal",
		classId: "update",
		importance: "normal",
		at: "2026-10-21T12:00:00Z",
		dueAt: null,
		needsAction: false,
		stalled: false,
		done: false,
		explanation: `Exact receipt ${index + 1}`,
		reactions: [],
	}),
	score: 1,
	unseen: true,
	deadline: false,
	factors: {},
}));
(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});
async function mount(onReact: Parameters<typeof FeedCard>[0]["onReact"]) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<>
				{items.map((item) => (
					<FeedCard
						key={item.id}
						item={item}
						actor="Cedar"
						busy={false}
						onReact={onReact}
						onWork={vi.fn()}
					/>
				))}
			</>,
		),
	);
}
const button = (row: Element, label: string) =>
	row.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const namedButton = (row: Element, label: string) =>
	[...row.querySelectorAll("button")].find(
		(node) => node.textContent === label,
	)!;
async function click(node: HTMLElement) {
	await act(async () => {
		node.focus();
		node.click();
	});
}
async function type(node: HTMLTextAreaElement, value: string) {
	await act(async () => {
		node.focus();
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(node, value);
		node.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

it("retains note text after a failed save", async () => {
	const onReact = vi.fn().mockResolvedValueOnce(false);
	await mount(onReact);
	const row = host.querySelectorAll("article")[1]!;
	await click(button(row, "Private note"));
	const field = row.querySelector<HTMLTextAreaElement>(
		'textarea[aria-label="Private note"]',
	)!;
	await type(field, "  Keep this exact note  ");
	await click(namedButton(row, "Save note"));
	expect(onReact).toHaveBeenCalledExactlyOnceWith(
		items[1],
		"comment",
		"Keep this exact note",
	);
	expect(field.value).toBe("  Keep this exact note  ");
});

it("keeps a needs-action link working when session storage is full", async () => {
	const item = { ...items[0]!, needsAction: true };
	const signal = vi.fn().mockResolvedValue(true);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<ul>
				<FocusRow
					item={item}
					actor="Cedar"
					busy={false}
					onReact={vi.fn()}
					onWork={vi.fn()}
					signal={signal}
					budgeted={false}
					session={{ id: "focus-session", openedAt: Date.now() }}
					events={[]}
					enabled={false}
					ignoredAfterMs={1000}
				/>
			</ul>,
		),
	);
	const link = host.querySelector<HTMLAnchorElement>(
		`a[href="${item.source}"]`,
	)!;
	const followLink = vi.fn((event: Event) => event.preventDefault());
	link.addEventListener("click", followLink);
	const setItem = vi
		.spyOn(Storage.prototype, "setItem")
		.mockImplementation(() => {
			throw new DOMException("Storage is full", "QuotaExceededError");
		});
	const reportError = vi.fn((event: ErrorEvent) => event.preventDefault());
	window.addEventListener("error", reportError);
	try {
		await click(link);
		expect(setItem).toHaveBeenCalledWith(
			"tedix-focus-origin",
			expect.any(String),
		);
		expect(reportError).not.toHaveBeenCalled();
		expect(followLink).toHaveBeenCalledOnce();
	} finally {
		window.removeEventListener("error", reportError);
		setItem.mockRestore();
	}
});
