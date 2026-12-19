import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { osQuery } from "@/lib/os-query-options";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import { WorkInteractionDecisionCard } from "./work-interaction-decision-card";

const { get, respond, routeOwnershipRequest } = vi.hoisted(() => ({
	get: vi.fn(() => new Promise<never>(() => {})),
	respond: vi.fn(),
	routeOwnershipRequest: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "workInteractions"
					? new Proxy(target.workInteractions, {
							get: (interactions, name) =>
								name === "get"
									? get
									: name === "respond"
										? respond
										: name === "routeOwnershipRequest"
											? routeOwnershipRequest
											: Reflect.get(interactions, name),
						})
					: Reflect.get(target, key),
		}),
	};
});
vi.mock("@/components/kumo/toast", () => ({ toast: { success: vi.fn() } }));

let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let host: HTMLDivElement;
afterEach(async () => {
	await act(async () => root?.unmount());
	client?.clear();
	host?.remove();
	vi.clearAllMocks();
});

const preview = WorkInteractionInboxRowSchema.parse({
	request: {
		id: "11111111-1111-4111-8111-111111111111",
		orgId: "22222222-2222-4222-8222-222222222222",
		workItemId: null,
		caseId: null,
		projectId: null,
		creatorSessionId: null,
		state: "open",
		requestedAt: "2026-10-18T08:00:00Z",
		dueAt: null,
		expiresAt: null,
		resolvedAt: null,
		metadata: {},
		subject: "Review the supplier reply?",
		prompt:
			"The supplier offered delivery on Tuesday. Please review the proposal.",
		kind: "question",
		version: 3,
		creatorType: "user",
		creatorId: "fictional-asker",
		requestedFromType: "user",
		requestedFromId: "fictional-person",
	},
	effectiveState: "open",
	canRespond: true,
	canCancel: false,
	workItem: null,
	responseCount: 0,
});

it("shows an accessible skeleton while reading the full request for a preview", async () => {
	client = new QueryClient();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkInteractionDecisionCard
					requestId={preview.request.id}
					preview={preview}
				/>
			</QueryClientProvider>,
		),
	);

	expect(get).toHaveBeenCalled();
	expect(host.textContent).toContain(preview.request.subject);
	expect(
		host.querySelector(
			'[data-slot="skeleton"][role="status"][aria-label="Loading request"]',
		),
	).not.toBeNull();
	expect(host.textContent).not.toContain("Loading request");
});

it.each([
	{ kind: "string", metadata: "x" },
	{ kind: "array", metadata: [] },
])(
	"shows the default actions when metadata is a non-object ($kind)",
	async ({ metadata }) => {
		client = new QueryClient({
			defaultOptions: { queries: { retry: false, staleTime: Infinity } },
		});
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
		const request = { ...preview.request, metadata };
		// Seed the raw payload to exercise metadata that violates the API type.
		client.setQueryData<unknown>(
			workInteractionDetailQueryOptions(request.id).queryKey,
			{
				request,
				effectiveState: "open",
				canRespond: true,
				canCancel: false,
				responses: { data: [], nextCursor: null, hasMore: false },
			},
		);
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkInteractionDecisionCard requestId={request.id} />
				</QueryClientProvider>,
			),
		);

		const labels = Array.from(
			host.querySelectorAll("[data-decision-actions] button"),
			(button) => button.textContent,
		);
		expect(labels).toContain("Answer");
		expect(labels).toContain("Decline");
	},
);

it("shows request wording on a failed send and lets the person retry", async () => {
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const request = {
		...preview.request,
		kind: "coordination" as const,
		workItemId: "33333333-3333-4333-8333-333333333333",
		requestedFromType: "tedi" as const,
		requestedFromId: "steward",
	};
	client.setQueryData(workInteractionDetailQueryOptions(request.id).queryKey, {
		request,
		effectiveState: "open",
		canRespond: false,
		canCancel: true,
		ownershipRecipients: [{ id: "admin", label: "Avery Admin" }],
		responses: { data: [], nextCursor: null, hasMore: false },
	});
	routeOwnershipRequest
		.mockRejectedValueOnce(new TypeError("Failed to fetch"))
		.mockResolvedValueOnce({
			...request,
			version: 4,
			requestedFromType: "user",
			requestedFromId: "admin",
			metadata: { ownershipRoute: { recipientName: "Avery Admin" } },
		});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkInteractionDecisionCard requestId={request.id} />
			</QueryClientProvider>,
		),
	);
	await act(async () =>
		host.querySelector<HTMLButtonElement>('[aria-label="Send to…"]')!.click(),
	);
	await act(async () =>
		[...document.querySelectorAll<HTMLElement>('[role="option"]')]
			.find((option) => option.textContent === "Avery Admin")!
			.click(),
	);
	const sendButton = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Send request",
	)!;
	await act(async () => sendButton.click());
	await vi.waitFor(() =>
		expect(host.querySelector('[role="alert"]')?.textContent).toBe(
			"The request could not be sent. Try again.",
		),
	);
	await act(async () => sendButton.click());
	await vi.waitFor(() => {
		expect(routeOwnershipRequest).toHaveBeenCalledWith({
			requestId: request.id,
			expectedRequestVersion: 3,
			recipientId: "admin",
		});
		expect(host.textContent).toContain("Request sent to Avery Admin.");
		expect(host.querySelector('[aria-label="Send to…"]')).toBeNull();
	});
});

it("opens the original lane ask instead of offering a misleading Yes", async () => {
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const request = {
		...preview.request,
		kind: "coordination" as const,
		metadata: {
			laneNudge: { requestId: "33333333-3333-4333-8333-333333333333" },
			cardPresentation: {
				version: 2,
				title: "Authorize access?",
				body: "Grants access and resumes testing.",
				recommendation: "The agent needs access.",
			},
		},
	};
	client.setQueryData(workInteractionDetailQueryOptions(request.id).queryKey, {
		request,
		effectiveState: "open",
		canRespond: true,
		canCancel: false,
		responses: { data: [], nextCursor: null, hasMore: false },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkInteractionDecisionCard requestId={request.id} />
			</QueryClientProvider>,
		),
	);
	expect(
		host.querySelector(
			'a[href="/work/interactions/33333333-3333-4333-8333-333333333333"]',
		)?.textContent,
	).toBe("Open original request");
	for (const label of ["Yes", "Answer", "No / Not needed"])
		expect(
			[...host.querySelectorAll("[data-decision-actions] button")].map(
				(button) => button.textContent,
			),
		).not.toContain(label);
	expect(host.querySelector("textarea")).toBeNull();
	expect(host.textContent).not.toContain("Grants access and resumes testing.");
});

it("shows the default actions when decision options repeat an ID", async () => {
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const request = {
		...preview.request,
		metadata: {
			decisionCard: {
				recommendedOptionId: "delivery",
				options: [
					{ id: "delivery", label: "Accept Tuesday" },
					{ id: "delivery", label: "Ask for Friday" },
				],
			},
		},
	};
	client.setQueryData(workInteractionDetailQueryOptions(request.id).queryKey, {
		request,
		effectiveState: "open",
		canRespond: true,
		canCancel: false,
		responses: { data: [], nextCursor: null, hasMore: false },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkInteractionDecisionCard requestId={request.id} />
			</QueryClientProvider>,
		),
	);

	const actions = [
		...host.querySelectorAll("[data-decision-actions] button"),
	].map((button) => button.textContent);
	expect(actions).toContain("Answer");
	expect(actions).not.toContain("Accept Tuesday");
	expect(actions).not.toContain("Ask for Friday");
});

it("exposes row review toggle state and distinguishes correction inputs for repeated labels", async () => {
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const rowReviewPreview = {
		...preview,
		latestDraft: null,
		request: {
			...preview.request,
			metadata: {
				schema: "tedix.row-review.v1",
				rowReview: {
					sheet: { outputId: preview.request.id, title: "Orders", revision: 1 },
					columns: { status: "Status", correction: "Correction" },
					rows: [
						{ row: 3, label: "Supplier", proposal: "Tuesday" },
						{ row: 8, label: "Supplier", proposal: "Friday" },
					],
				},
			},
		},
	};
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkInteractionDecisionCard
					requestId={preview.request.id}
					preview={rowReviewPreview}
				/>
			</QueryClientProvider>,
		),
	);

	const buttons = host.querySelectorAll<HTMLButtonElement>(
		"[data-row-review-row] button",
	);
	const pressed = () =>
		Array.from(buttons, (button) => button.getAttribute("aria-pressed"));
	expect(pressed()).toEqual(["false", "false", "false", "false"]);
	await act(async () => buttons[0]!.click());
	expect(pressed()).toEqual(["true", "false", "false", "false"]);
	await act(async () => {
		buttons[1]!.click();
		buttons[3]!.click();
	});
	expect(pressed()).toEqual(["false", "true", "false", "true"]);
	expect(
		[...host.querySelectorAll("[data-row-review-row] input")].map((input) =>
			input.getAttribute("aria-label"),
		),
	).toEqual(["Correction for 1. Supplier", "Correction for 2. Supplier"]);
	await act(async () => buttons[1]!.click());
	expect(pressed()).toEqual(["false", "false", "false", "true"]);
});

it("retains the last successful detail and typed answer when a refresh fails, then recovers", async () => {
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	const options = workInteractionDetailQueryOptions(preview.request.id);
	const data = {
		request: preview.request,
		effectiveState: "open" as const,
		canRespond: true,
		canCancel: false,
		latestDraft: null,
		responses: { data: [], nextCursor: null, hasMore: false },
	};
	client.setQueryData(options.queryKey, data);
	// The linked-decisions panel loads separately; its own failure is not
	// this refresh's alert.
	client.setQueryData(
		osQuery.decisionGraph.getContext.queryOptions({
			input: { cardId: preview.request.id, maxHops: 4 },
		}).queryKey,
		{ context: { chain: [] }, explanation: "No linked decisions." } as never,
	);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkInteractionDecisionCard
					requestId={preview.request.id}
					preview={preview}
				/>
			</QueryClientProvider>,
		),
	);
	const answer = host.querySelector("textarea")!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(answer, "Friday works");
		answer.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => {
		await client
			.fetchQuery({
				...options,
				retry: false,
				staleTime: 0,
				queryFn: async () => {
					throw new Error("backend slow");
				},
			})
			.catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
	expect(client.getQueryData(options.queryKey)).toEqual(data);
	expect(host.textContent).toContain(preview.request.subject);
	expect(host.querySelector("textarea")).toBe(answer);
	expect(answer.value).toBe("Friday works");
	expect(host.querySelectorAll('[role="alert"]')).toHaveLength(0);
	expect(host.textContent).toContain("Some items couldn't load");
	await act(async () => {
		await client.fetchQuery({
			...options,
			retry: false,
			staleTime: 0,
			queryFn: async () => data,
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
	expect(host.textContent).not.toContain("couldn't load");
});
