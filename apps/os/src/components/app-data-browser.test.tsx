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
const record = (key: string, revision = 1, extra: object = {}) => ({
	key,
	revision,
	value: { count: revision },
	deleted: false,
	accessEnvelope: { version: 1, sources: [] },
	executionId: "33333333-3333-4333-8333-333333333333",
	updatedAt: "2026-12-01T10:00:00.000Z",
	...extra,
});

afterEach(() => {
	document.body.replaceChildren();
	vi.clearAllMocks();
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

/** The confirm button of the open delete question. */
function confirmDelete() {
	return [
		...document.querySelectorAll<HTMLButtonElement>(
			'[role="alertdialog"] button',
		),
	].find((element) => element.textContent?.trim() === "Delete");
}

async function setup(
	sources: { appState?: boolean; serverStorage?: boolean } = {},
) {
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
					{...sources}
				/>
			</QueryClientProvider>,
		);
	});
}

describe("AppDataBrowser", () => {
	it("says when the app has saved nothing, and hides deleted records", async () => {
		api.list.mockResolvedValue({
			items: [record("gone", 2, { deleted: true, value: null })],
			nextAfter: null,
		});
		await setup();
		await until(() => !!document.querySelector("[data-app-data-empty]"));
		expect(
			document.querySelector("[data-app-data-empty]")?.textContent,
		).toContain("has not saved any data yet");
		expect(document.querySelector("[data-app-data-key]")).toBeNull();
	});

	it("shows why the data could not be read", async () => {
		api.list.mockRejectedValue(
			Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" }),
		);
		await setup();
		await until(() => !!document.querySelector('[role="alert"]'));
		expect(document.querySelector('[role="alert"]')?.textContent).toMatch(
			/not allowed to show this app's data/,
		);
	});

	it("deletes with the revision it saw and reports a conflict without retrying it", async () => {
		api.list.mockResolvedValue({
			items: [record("sync:cursor", 4)],
			nextAfter: null,
		});
		api.ownerDelete.mockResolvedValue({ outcome: "conflict", record: null });
		await setup();
		await until(() => !!button("Delete sync:cursor"));
		await act(async () => button("Delete sync:cursor")!.click());
		await until(() => !!confirmDelete());
		await act(async () => confirmDelete()!.click());
		await until(() => api.ownerDelete.mock.calls.length > 0);
		const sent = api.ownerDelete.mock.calls[0]![0];
		expect(sent).toMatchObject({
			workspaceId,
			gadgetId,
			key: "sync:cursor",
			expectedRevision: 4,
		});
		expect(sent.idempotencyKey).toEqual(expect.any(String));
		await until(
			() =>
				!!document.body.textContent?.includes("changed after you opened it"),
		);
		expect(confirmDelete()?.disabled).toBe(true);
		expect(toasts.success).not.toHaveBeenCalled();
		// The list is read again so the newer revision is what the person sees.
		expect(api.list.mock.calls.length).toBeGreaterThan(1);
	});

	it("opens a value and removes the record after an applied delete", async () => {
		api.list.mockResolvedValueOnce({
			items: [record("a"), record("b")],
			nextAfter: null,
		});
		api.ownerDelete.mockResolvedValue({
			outcome: "applied",
			record: record("a", 2, { deleted: true, value: null }),
		});
		await setup();
		await until(() => !!button("Open a"));
		await act(async () => button("Open a")!.click());
		expect(document.querySelector("pre")?.textContent).toContain('"count": 1');
		api.list.mockResolvedValue({ items: [record("b")], nextAfter: null });
		await act(async () => button("Delete a")!.click());
		await until(() => !!confirmDelete());
		await act(async () => confirmDelete()!.click());
		await until(() => toasts.success.mock.calls.length > 0);
		await until(() => !document.querySelector('[data-app-data-key="a"]'));
		expect(document.querySelector('[data-app-data-key="b"]')).not.toBeNull();
	});
	it("lists a runtime app's server storage and deletes a key after confirming", async () => {
		api.listStorage.mockResolvedValueOnce({
			items: [
				{ key: "n", value: 3, size: 1 },
				{ key: "big", value: null, size: 70000, omitted: "too_large" },
			],
			nextAfter: null,
		});
		api.deleteStorage.mockResolvedValue({ deleted: true });
		await setup({ appState: false, serverStorage: true });
		await until(() => !!button("Delete n"));
		expect(api.list).not.toHaveBeenCalled();
		expect(button("Open big")).toBeNull();
		expect(
			document.querySelector('[data-app-data-key="big"]')?.textContent,
		).toContain("too large to show here");
		api.listStorage.mockResolvedValue({
			items: [{ key: "big", value: null, size: 70000, omitted: "too_large" }],
			nextAfter: null,
		});
		await act(async () => button("Delete n")!.click());
		await until(() => !!confirmDelete());
		expect(api.deleteStorage).not.toHaveBeenCalled();
		await act(async () => confirmDelete()!.click());
		await until(() => api.deleteStorage.mock.calls.length > 0);
		expect(api.deleteStorage.mock.calls[0]![0]).toEqual({
			workspaceId,
			gadgetId,
			key: "n",
		});
		await until(() => !document.querySelector('[data-app-data-key="n"]'));
		expect(toasts.success).toHaveBeenCalledWith("Deleted “n”");
	});
});
