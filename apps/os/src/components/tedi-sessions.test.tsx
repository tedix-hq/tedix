import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	remove: vi.fn(),
	removeMany: vi.fn(),
	update: vi.fn(),
	canManage: { value: true },
}));
vi.mock("@/lib/tedi-permissions", () => ({
	useCanManageTedis: () => mocks.canManage.value,
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tedis: {
			listSessionStates: mocks.list,
			deleteSession: mocks.remove,
			deleteSessions: mocks.removeMany,
			updateSessionState: mocks.update,
		},
	},
}));
import { TediSessions } from "./tedi-sessions";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function waitFor(predicate: () => boolean) {
	for (let i = 0; i < 200 && !predicate(); i++) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
	}
	expect(predicate()).toBe(true);
}

const TEDI_ID = "00000000-0000-4000-8000-000000000001";

function state(
	sessionKey: string,
	title: string | null,
	deletedAt: string | null,
) {
	return {
		id: sessionKey,
		organizationId: "org_1",
		tediId: TEDI_ID,
		userId: "user:1",
		sessionKey,
		title,
		pinnedAt: null,
		deletedAt,
		lastSeenAt: null,
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-01T00:00:00.000Z",
	};
}

it("lists live sessions and deletes one only after confirming", async () => {
	mocks.list.mockResolvedValue({
		states: [
			state("agent:main:main", "Main chat", null),
			state("agent:main:old", "Old chat", "2026-12-02T00:00:00.000Z"),
		],
	});
	mocks.remove.mockResolvedValue({
		success: true,
		sessionKey: "agent:main:main",
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<TediSessions tediId={TEDI_ID} />
			</QueryClientProvider>,
		),
	);
	await waitFor(() => host.textContent?.includes("Main chat") === true);
	expect(host.textContent).not.toContain("Old chat");

	const open = host.querySelector<HTMLButtonElement>(
		'button[aria-label="Delete session Main chat"]',
	)!;
	const findConfirm = () =>
		[...document.body.querySelectorAll("button")].find(
			(b) => b.textContent === "Delete session",
		);
	await act(async () => open.click());
	await waitFor(() => findConfirm() !== undefined);
	expect(mocks.remove).not.toHaveBeenCalled();

	await act(async () => findConfirm()!.click());
	await waitFor(() => mocks.remove.mock.calls.length > 0);
	expect(mocks.remove.mock.calls[0]?.[0]).toEqual({
		tediId: TEDI_ID,
		sessionKey: "agent:main:main",
	});
	act(() => root.unmount());
	host.remove();
});

async function mount() {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<TediSessions tediId={TEDI_ID} />
			</QueryClientProvider>,
		),
	);
	await waitFor(() => host.textContent?.includes("Main chat") === true);
	return {
		host,
		unmount: () => {
			act(() => root.unmount());
			host.remove();
		},
	};
}

const findButton = (root: ParentNode, label: string) =>
	[...root.querySelectorAll("button")].find((b) => b.textContent === label);

it("previews the count, then deletes older sessions after confirming and refreshes the list", async () => {
	mocks.canManage.value = true;
	mocks.list.mockClear();
	mocks.list.mockResolvedValue({
		states: [state("agent:main:main", "Main chat", null)],
	});
	mocks.removeMany
		.mockResolvedValueOnce({ matched: ["a", "b"], deleted: 0, dryRun: true })
		.mockResolvedValueOnce({ matched: ["a", "b"], deleted: 2, dryRun: false });
	const { host, unmount } = await mount();
	const listCalls = mocks.list.mock.calls.length;

	await act(async () => findButton(host, "90 days")!.click());
	await act(async () => findButton(host, "Delete older sessions")!.click());
	await waitFor(
		() => findButton(document.body, "Delete sessions") !== undefined,
	);
	expect(mocks.removeMany).toHaveBeenCalledTimes(1);
	expect(mocks.removeMany.mock.calls[0]?.[0]).toEqual({
		tediId: TEDI_ID,
		olderThanDays: 90,
		dryRun: true,
	});
	expect(document.body.textContent).toContain(
		"2 sessions with no activity in the last 90 days",
	);

	await act(async () => findButton(document.body, "Delete sessions")!.click());
	await waitFor(() => mocks.removeMany.mock.calls.length === 2);
	expect(mocks.removeMany.mock.calls[1]?.[0]).toEqual({
		tediId: TEDI_ID,
		olderThanDays: 90,
		dryRun: false,
	});
	await waitFor(() => mocks.list.mock.calls.length > listCalls);
	unmount();
});

it("deletes nothing when no session is old enough, and hides the action without permission", async () => {
	mocks.canManage.value = true;
	mocks.removeMany.mockReset();
	mocks.removeMany.mockResolvedValue({ matched: [], deleted: 0, dryRun: true });
	mocks.list.mockResolvedValue({
		states: [state("agent:main:main", "Main chat", null)],
	});
	let view = await mount();
	await act(async () =>
		findButton(view.host, "Delete older sessions")!.click(),
	);
	await waitFor(
		() =>
			view.host.textContent?.includes(
				"No sessions have been idle for more than 30 days.",
			) === true,
	);
	expect(findButton(document.body, "Delete sessions")).toBeUndefined();
	expect(mocks.removeMany).toHaveBeenCalledTimes(1);
	view.unmount();

	mocks.canManage.value = false;
	view = await mount();
	expect(findButton(view.host, "Delete older sessions")).toBeUndefined();
	view.unmount();
});

it("lists pinned sessions first and renames and pins through updateSessionState", async () => {
	mocks.canManage.value = true;
	mocks.list.mockResolvedValue({
		states: [
			state("agent:main:main", "Main chat", null),
			{
				...state("agent:main:pinned", "Pinned chat", null),
				pinnedAt: "2026-12-03T00:00:00.000Z",
			},
		],
	});
	mocks.update.mockResolvedValue({});
	const { host, unmount } = await mount();
	const text = host.textContent ?? "";
	expect(text.indexOf("Pinned chat")).toBeLessThan(text.indexOf("Main chat"));

	await act(async () =>
		host
			.querySelector<HTMLButtonElement>(
				'button[aria-label="Pin session Main chat"]',
			)!
			.click(),
	);
	await waitFor(() => mocks.update.mock.calls.length === 1);
	expect(mocks.update.mock.calls[0]?.[0]).toEqual({
		tediId: TEDI_ID,
		sessionKey: "agent:main:main",
		pinned: true,
	});

	await act(async () =>
		host
			.querySelector<HTMLButtonElement>(
				'button[aria-label="Rename session Main chat"]',
			)!
			.click(),
	);
	const input = host.querySelector<HTMLInputElement>("input")!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(input, "Renamed");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => findButton(host, "Save")!.click());
	await waitFor(() => mocks.update.mock.calls.length === 2);
	expect(mocks.update.mock.calls[1]?.[0]).toEqual({
		tediId: TEDI_ID,
		sessionKey: "agent:main:main",
		title: "Renamed",
	});
	unmount();
});
