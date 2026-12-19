import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { OutboundRecord } from "@tedix/api-contract/schemas/outbound";
import { LOCAL_OUTBOUND } from "../../dev/outbound-fixture";
import { osQuery } from "@/lib/os-query-options";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { OutboundReviewCard } from "./outbound-review-card";
import { OutboundStyleProfile } from "./outbound-style-profile";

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

const { actOutbound, readProfile, readAccounts } = vi.hoisted(() => ({
	actOutbound: vi.fn(),
	readProfile: vi.fn(),
	readAccounts: vi.fn(),
}));
vi.mock("@/components/kumo/toast", () => ({ toast: { success: vi.fn() } }));
vi.mock("@/lib/api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/api")>();
	const outbound = new Proxy(actual.osApi.workInteractions.outbound, {
		get(target, key) {
			if (key === "act") return actOutbound;
			if (key === "profile") return readProfile;
			if (key === "accounts") return readAccounts;
			return Reflect.get(target, key);
		},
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
const gmailAccount = {
	id: connectionId,
	label: "Rosa Gmail",
	readAccess: "unknown",
} as const;
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	host?.remove();
	actOutbound.mockReset();
	readProfile.mockReset();
	readAccounts.mockReset();
});
it("retries each failed outbound style read without repeating the other", async () => {
	readProfile.mockRejectedValueOnce(new Error("Profile unavailable"));
	readAccounts.mockRejectedValueOnce(new Error("Accounts unavailable"));
	readProfile.mockResolvedValue({
		approvals: [],
		decisionCount: 0,
		approvalCount: 0,
		preferences: ["Keep the greeting short."],
		lessons: [],
		sentExamples: 0,
		sentStyleHints: [],
	});
	readAccounts.mockResolvedValue([
		{ id: connectionId, label: "Rosa Gmail", readAccess: "unknown" },
	]);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root!.render(
			<QueryClientProvider client={client}>
				<OutboundStyleProfile />
			</QueryClientProvider>,
		),
	);

	const profileError = "Style profile could not be loaded";
	const accountsError = "Gmail accounts could not be loaded";
	await vi.waitFor(() => {
		expect(host!.textContent).toContain(profileError);
		expect(host!.textContent).toContain(accountsError);
	});
	const retry = (title: string) =>
		[...host!.querySelectorAll('[data-slot="load-error"]')]
			.find((error) => error.textContent?.includes(title))
			?.querySelector<HTMLButtonElement>(":scope > button");
	const retryProfile = retry(profileError);
	expect(retryProfile?.textContent).toBe("Retry");
	await act(async () => retryProfile!.click());
	await vi.waitFor(() =>
		expect(host!.textContent).toContain("Keep the greeting short."),
	);
	expect(host!.textContent).not.toContain(profileError);
	expect(readProfile).toHaveBeenCalledTimes(2);
	expect(readAccounts).toHaveBeenCalledTimes(1);

	const retryAccounts = retry(accountsError);
	expect(retryAccounts?.textContent).toBe("Retry");
	await act(async () => retryAccounts!.click());
	await vi.waitFor(() => expect(host!.textContent).toContain("Rosa Gmail"));
	expect(host!.textContent).not.toContain(accountsError);
	expect(readAccounts).toHaveBeenCalledTimes(2);
	expect(readProfile).toHaveBeenCalledTimes(2);
});

async function mountOutbound(withCachedAccount = true) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	if (withCachedAccount) {
		client.setQueryData(
			osQuery.workInteractions.outbound.accounts.queryOptions({ input: {} })
				.queryKey,
			[gmailAccount],
		);
	}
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
	it("refetches failed Gmail accounts and fills the open Send dialog", async () => {
		readAccounts
			.mockRejectedValueOnce(new Error("Accounts unavailable"))
			.mockResolvedValueOnce([gmailAccount]);
		await mountOutbound(false);
		await pressButton("Send");
		const dialog = document.querySelector('[role="alertdialog"]')!;
		await vi.waitFor(() =>
			expect(dialog.textContent).toContain(
				"Your Gmail connections could not be loaded.",
			),
		);
		await pressButton("Retry");
		await act(async () =>
			dialog
				.querySelector<HTMLButtonElement>('[aria-label="Your Gmail account"]')!
				.click(),
		);
		await vi.waitFor(() =>
			expect(document.querySelector('[role="option"]')?.textContent).toContain(
				gmailAccount.label,
			),
		);
		expect(readAccounts).toHaveBeenCalledTimes(2);
		expect(actOutbound).not.toHaveBeenCalled();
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
