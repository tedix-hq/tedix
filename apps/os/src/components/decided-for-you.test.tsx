import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const list = vi.hoisted(() => vi.fn());
const reopen = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: {
		workInteractions: {
			listDecidedForYou: list,
			reopenDelegatedApproval: reopen,
		},
	},
}));
import { DecidedForYou } from "./decided-for-you";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const receipt = {
	ownerId: "owner",
	actorType: "tedi" as const,
	actorId: "tedi",
	actorName: "Tedi",
	reason: "Routine",
};
const row = (n: number) => ({
	id: `decision-${n}`,
	source: "runtime" as const,
	requestId: `10000000-0000-4000-8000-00000000000${n}`,
	subject: `Subject ${n}`,
	decision: "approved",
	decidedAt: "2026-12-01T00:00:00.000Z",
	undoneAt: null,
	workItemId: null,
	receipt,
});
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let client: QueryClient;

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	client.clear();
	list.mockReset();
	reopen.mockReset();
});
async function mount() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<DecidedForYou />
			</QueryClientProvider>,
		),
	);
}
const flush = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
const buttons = (label: string) =>
	[...document.body.querySelectorAll<HTMLButtonElement>("button")].filter(
		(button) => button.textContent?.includes(label),
	);

it("shows skeleton rows while loading and retries after a failed read", async () => {
	list.mockReturnValueOnce(new Promise(() => {}));
	await mount();
	expect(host.querySelector('[data-list-state="loading"]')).not.toBeNull();
	expect(host.textContent).not.toContain("Loading decisions…");
	await act(async () => root.unmount());
	host.remove();
	client.clear();

	list.mockReset();
	list
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValue({ data: [row(1)], nextBefore: null });
	await mount();
	await flush();
	expect(host.querySelector('[data-list-state="error"]')).not.toBeNull();
	await act(async () => buttons("Try again")[0]!.click());
	await flush();
	expect(host.textContent).toContain("Subject 1");
});

it("asks before undoing an approval and loads only the clicked row", async () => {
	list.mockResolvedValue({ data: [row(1), row(2)], nextBefore: null });
	let finish!: (value: { id: string }) => void;
	reopen.mockReturnValue(new Promise((resolve) => (finish = resolve)));
	await mount();
	await flush();

	await act(async () => buttons("Undo approval")[0]!.click());
	expect(reopen).not.toHaveBeenCalled();
	const dialog = document.body.querySelector('[role="alertdialog"]')!;
	expect(dialog.textContent).toContain("cancels the tool calls");

	await act(async () =>
		[...dialog.querySelectorAll("button")]
			.find((button) => button.textContent === "Undo approval")!
			.click(),
	);
	expect(reopen).toHaveBeenCalledExactlyOnceWith({
		requestId: row(1).requestId,
		source: "runtime",
		undo: true,
	});
	await flush();
	expect(dialog.textContent).toContain("Undoing…");
	const second = buttons("Undo approval").find(
		(button) => !dialog.contains(button),
	);
	expect(second?.getAttribute("aria-busy")).toBeNull();
	expect(second?.disabled).toBe(false);
	await act(async () => finish({ id: "review-1" }));
});
