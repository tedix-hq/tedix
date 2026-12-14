import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { OutboundRecord } from "@tedix/api-contract/schemas/outbound";
import { LOCAL_OUTBOUND } from "../../dev/outbound-fixture";
import { osQuery } from "@/lib/os-query-options";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { OutboundReviewCard } from "./outbound-card";

function card(record: OutboundRecord) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(
		osQuery.workInteractions.outbound.accounts.queryOptions({ input: {} })
			.queryKey,
		[],
	);
	client.setQueryData(tediRosterQueryOptions(100).queryKey, {
		data: [],
		pagination: { total: 0, limit: 100, offset: 0, hasMore: false },
	});
	return new DOMParser().parseFromString(
		renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<OutboundReviewCard record={record} />
			</QueryClientProvider>,
		),
		"text/html",
	);
}

it("keeps raw HTML in a draft inert", () => {
	const record: OutboundRecord = {
		...LOCAL_OUTBOUND,
		outbound: {
			...LOCAL_OUTBOUND.outbound,
			draft: {
				...LOCAL_OUTBOUND.outbound.draft,
				body: "Hi Lina\n\n<script>alert('fictional')</script>",
			},
		},
	};
	const doc = card(record);
	expect(doc.querySelector("script")).toBeNull();
	expect(doc.body.textContent).toContain("<script>");
});

const { actOutbound } = vi.hoisted(() => ({ actOutbound: vi.fn() }));
vi.mock("@/components/kumo/toast", () => ({ toast: { success: vi.fn() } }));
vi.mock("@/lib/api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/api")>();
	const outbound = new Proxy(actual.osApi.workInteractions.outbound, {
		get: (target, key) =>
			key === "act" ? actOutbound : Reflect.get(target, key),
	});
	const interactions = new Proxy(actual.osApi.workInteractions, {
		get: (target, key) =>
			key === "outbound" ? outbound : Reflect.get(target, key),
	});
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "workInteractions" ? interactions : Reflect.get(target, key),
		}),
	};
});

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement | undefined;
const connectionId = "22222222-2222-4222-8222-222222222222";
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	host?.remove();
	actOutbound.mockReset();
});
async function mountOutbound() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(
		osQuery.workInteractions.outbound.accounts.queryOptions({ input: {} })
			.queryKey,
		[{ id: connectionId, label: "Rosa Gmail", readAccess: "unknown" }],
	);
	client.setQueryData(tediRosterQueryOptions(100).queryKey, {
		data: [],
		pagination: { total: 0, limit: 100, offset: 0, hasMore: false },
	});
	vi.spyOn(client, "invalidateQueries").mockResolvedValue(undefined);
	actOutbound.mockResolvedValue(LOCAL_OUTBOUND);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root!.render(
			<QueryClientProvider client={client}>
				<OutboundReviewCard record={LOCAL_OUTBOUND} />
			</QueryClientProvider>,
		),
	);
}
async function pressButton(label: string) {
	const target = [...document.querySelectorAll("button")].find(
		(element) => element.textContent?.trim() === label,
	);
	expect(target).toBeDefined();
	await act(async () => target!.click());
}
/** "Give feedback" and other quiet controls live in the card's "⋯" menu. */
async function chooseMenuItem(label: string) {
	const more = document.querySelector<HTMLButtonElement>(
		'button[aria-label="More actions"]',
	);
	expect(more).not.toBeNull();
	await act(async () => more!.click());
	const item = [
		...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
	].find((entry) => entry.textContent === label);
	expect(item, label).toBeDefined();
	await act(async () => item!.click());
}
async function enter(label: string, value: string) {
	const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
		`[aria-label="${label}"]`,
	)!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			input instanceof HTMLTextAreaElement
				? HTMLTextAreaElement.prototype
				: HTMLInputElement.prototype,
			"value",
		)!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("outbound decisions through the shared card", () => {
	it("keeps Send behind explicit connection consent", async () => {
		await mountOutbound();
		await pressButton("Send");
		expect(actOutbound).not.toHaveBeenCalled();
		const confirm = [...document.querySelectorAll("button")].find(
			(element) => element.textContent === "Confirm",
		)!;
		expect(confirm.disabled).toBe(true);
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[aria-label="Your Gmail account"]')!
				.click(),
		);
		const option = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		].find((element) => element.textContent?.includes("Rosa Gmail"));
		expect(option).toBeDefined();
		await act(async () => option!.click());
		await pressButton("Confirm");
		expect(actOutbound).toHaveBeenCalledWith({
			workItemId: LOCAL_OUTBOUND.workItemId,
			expectedVersion: 3,
			action: "approve_send",
			connectionInstanceId: connectionId,
			elapsedMs: expect.any(Number),
		});
	});
	it("sends free-text feedback as feedback, never as approval", async () => {
		await mountOutbound();
		await chooseMenuItem("Give feedback");
		await enter("Optional feedback", "Keep this to two short paragraphs.");
		await pressButton("Send feedback");
		expect(actOutbound).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "feedback",
				feedback: "Keep this to two short paragraphs.",
			}),
		);
	});
});
