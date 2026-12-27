import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@/components/kumo/toast", () => ({ toast: toasts }));

const api = vi.hoisted(() => ({
	list: vi.fn(),
	ownerDelete: vi.fn(),
	listStorage: vi.fn(),
	deleteStorage: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osGadgetState: { list: api.list, ownerDelete: api.ownerDelete },
		osAppRuntime: {
			listStorage: api.listStorage,
			deleteStorage: api.deleteStorage,
		},
		osWorkspaces: { gadgets: {}, workspaces: {}, outputs: {} },
	},
}));

import { AppDataBrowser } from "./app-data-browser";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const workspaceId = "11111111-1111-4111-8111-111111111111";
const gadgetId = "22222222-2222-4222-8222-222222222222";
const record = (key: string, revision = 1) => ({
	key,
	revision,
	value: { count: revision },
	deleted: false,
	updatedAt: "2026-12-01T10:00:00.000Z",
});

afterEach(() => {
	document.body.replaceChildren();
	vi.resetAllMocks();
});

const settle = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

async function until(ready: () => boolean) {
	for (let turn = 0; turn < 200 && !ready(); turn++) await settle();
}

function button(label: string) {
	return document.querySelector<HTMLButtonElement>(
		`button[aria-label="${label}"]`,
	);
}

function action(label: string) {
	return [...document.querySelectorAll("button")].find(
		(element) => element.textContent === label,
	);
}

const savedKeys = () => [
	...document.querySelectorAll<HTMLElement>(
		'ol[aria-label="Saved records"] code',
	),
];

function confirmDelete() {
	return [
		...document.querySelectorAll<HTMLButtonElement>(
			'[role="alertdialog"] button',
		),
	].find((element) => element.textContent?.trim() === "Delete");
}

async function setup() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	await act(async () => {
		createRoot(host).render(
			<QueryClientProvider client={client}>
				<AppDataBrowser
					workspaceId={workspaceId}
					gadgetId={gadgetId}
					title="Coordinator"
				/>
			</QueryClientProvider>,
		);
	});
}

describe("AppDataBrowser", () => {
	it("recovers from an initial load failure and exposes the full long key", async () => {
		const key = `sync:checkpoint/${"segment/".repeat(12)}latest`;
		api.list.mockRejectedValueOnce(new Error("Records unavailable"));
		api.list.mockResolvedValueOnce({
			items: [record(key)],
			nextAfter: null,
		});
		await setup();
		await until(() => !!action("Try again"));
		await act(async () => action("Try again")!.click());
		await until(() => savedKeys().length > 0);
		expect(savedKeys()[0]?.title).toBe(key);
		expect(action("Try again")).toBeUndefined();
	});

	it("keeps loaded records visible and retries only the failed next page", async () => {
		api.list
			.mockResolvedValueOnce({
				items: [record("sync:first")],
				nextAfter: "sync:first",
			})
			.mockRejectedValueOnce(new Error("Next page unavailable"))
			.mockResolvedValueOnce({
				items: [record("sync:second")],
				nextAfter: null,
			});
		const keys = () => savedKeys().map((element) => element.textContent);

		await setup();
		await until(() => !!action("Show more"));
		await act(async () => action("Show more")!.click());
		await until(() => !!action("Try again"));
		expect(keys()).toEqual(["sync:first"]);
		expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy();

		await act(async () => action("Try again")!.click());
		await until(() => savedKeys().length === 2);
		expect(keys()).toEqual(["sync:first", "sync:second"]);
		expect(action("Try again")).toBeUndefined();
		expect(action("Show more")).toBeUndefined();
		expect(api.list.mock.calls.map(([input]) => input.after)).toEqual([
			undefined,
			"sync:first",
			"sync:first",
		]);
	});

	it("deletes with the revision it saw and reports a conflict without retrying it", async () => {
		api.list
			.mockResolvedValueOnce({
				items: [record("sync:cursor", 4)],
				nextAfter: null,
			})
			.mockResolvedValue({
				items: [record("sync:cursor", 5)],
				nextAfter: null,
			});
		api.ownerDelete.mockResolvedValue({ outcome: "conflict", record: null });
		await setup();
		await until(() => !!button("Delete sync:cursor"));
		await act(async () => button("Delete sync:cursor")!.click());
		await until(() => !!confirmDelete());
		await act(async () => confirmDelete()!.click());
		const dialog = () =>
			document.querySelector('[role="alertdialog"]')?.textContent;
		await until(() => !!dialog()?.includes("changed"));
		expect(dialog()).toContain("changed");
		expect(confirmDelete()?.disabled).toBe(true);
		expect(api.ownerDelete).toHaveBeenCalledTimes(1);
		expect(api.ownerDelete.mock.calls[0]![0]).toMatchObject({
			workspaceId,
			gadgetId,
			key: "sync:cursor",
			expectedRevision: 4,
			idempotencyKey: expect.any(String),
		});
		expect(toasts.success).not.toHaveBeenCalled();
		expect(
			document.querySelector('ol[aria-label="Saved records"]')?.textContent,
		).toContain("Revision 5");
	});
});
