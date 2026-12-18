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

/** The confirm button of the open delete question. */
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
	it("reloads failed records on Try again and shows their full key titles", async () => {
		const keys = [
			"sync:cursor",
			`sync:checkpoint/${"segment/".repeat(12)}latest`,
		];
		api.list.mockRejectedValueOnce(new Error("Records unavailable"));
		api.list.mockResolvedValueOnce({
			items: keys.map((key) => record(key)),
			nextAfter: null,
		});
		const tryAgain = () =>
			Array.from(document.querySelectorAll("button")).find(
				(element) => element.textContent === "Try again",
			);
		const savedRecords = () =>
			document.querySelector('ol[aria-label="Saved records"]');

		await setup();
		await until(() => !!tryAgain());
		expect(api.list).toHaveBeenCalledTimes(1);
		expect(savedRecords()).toBeNull();
		await act(async () => tryAgain()!.click());
		await until(() => !!savedRecords());

		expect(api.list).toHaveBeenCalledTimes(2);
		expect(tryAgain()).toBeUndefined();
		const keyElements = [...savedRecords()!.querySelectorAll("code")];
		expect(keyElements.map((element) => element.textContent)).toEqual(keys);
		expect(keyElements.map((element) => element.title)).toEqual(keys);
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
		const action = (label: string) =>
			[...document.querySelectorAll("button")].find(
				(element) => element.textContent === label,
			);
		const savedKeys = () =>
			[...document.querySelectorAll('ol[aria-label="Saved records"] code')].map(
				(element) => element.textContent,
			);

		await setup();
		await until(() => !!action("Show more"));
		await act(async () => action("Show more")!.click());
		await until(() => !!action("Retry"));
		expect(savedKeys()).toEqual(["sync:first"]);
		expect(action("Show more")).toBeDefined();
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"Could not load more records",
		);

		await act(async () => action("Retry")!.click());
		await until(() => savedKeys().length === 2);
		expect(savedKeys()).toEqual(["sync:first", "sync:second"]);
		expect(action("Retry")).toBeUndefined();
		expect(action("Show more")).toBeUndefined();
		expect(api.list.mock.calls.map(([input]) => input.after)).toEqual([
			undefined,
			"sync:first",
			"sync:first",
		]);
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
});
