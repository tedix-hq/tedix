import { act, type ContextType } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { decisionAnswerCopy } from "@tedix/api-contract/utils/decision-answer-copy";
import { osQuery } from "@/lib/os-query-options";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import { WorkInteractionDecisionCard } from "./work-interaction-decision-card";
import { CardFaceContext } from "./deck-presentation-context";
import { WorkActorDirectoryContext } from "./work-actor-avatar";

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

const detail = <T,>(request: T, overrides = {}) => ({
	request,
	effectiveState: "open" as const,
	canRespond: true,
	canCancel: false,
	responses: { data: [], nextCursor: null, hasMore: false },
	...overrides,
});

const mount = async (
	props: { requestId: string; preview?: typeof preview },
	seed?: (client: QueryClient) => void,
	face: ContextType<typeof CardFaceContext> = null,
) => {
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	seed?.(client);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkActorDirectoryContext.Provider
					value={new Map([["user:fictional-person", { name: "Morgan" }]])}
				>
					<CardFaceContext.Provider value={face}>
						<WorkInteractionDecisionCard {...props} />
					</CardFaceContext.Provider>
				</WorkActorDirectoryContext.Provider>
			</QueryClientProvider>,
		),
	);
};

const actionLabels = () =>
	[...host.querySelectorAll("[data-decision-actions] button")].map(
		(button) => button.textContent,
	);

it.each([
	["Take over", "handoff_accepted", true, "Yes."],
	["Leave with current owner", "handoff_declined", true, "No."],
	["Decide later", "handoff_declined", false, "Not now."],
])(
	"explains what %s does and sends the matching handoff reply",
	async (label, responseKind, resolvesRequest, body) => {
		const request = {
			...preview.request,
			workItemId: "33333333-3333-4333-8333-333333333333",
			kind: "handoff" as const,
			subject: "Take over the supplier review?",
			prompt: "Can you take over the review and confirm the delivery date?",
		};
		respond.mockResolvedValueOnce({ status: "recorded" });
		await mount({ requestId: request.id }, (client) =>
			client.setQueryData(
				workInteractionDetailQueryOptions(request.id).queryKey,
				detail(request),
			),
		);
		expect(host.textContent).toContain(request.prompt);
		const buttons = [
			...host.querySelectorAll<HTMLButtonElement>("[data-decision-option]"),
		];
		expect(buttons.map((button) => button.textContent)).toEqual([
			"Take over",
			"Leave with current owner",
			"Decide later",
		]);
		expect(host.querySelector("[data-recommended]")).toBeNull();
		expect(host.textContent).toContain("No recommendation given.");
		expect(host.textContent).toContain("without changing the task's assignee");
		expect(host.textContent).toContain("the requester gets your decline");
		expect(host.textContent).toContain(
			"refresh Needs you to answer later, with no scheduled reminder",
		);
		const button = buttons.find((button) => button.textContent === label)!;
		await act(async () => button.click());
		expect(respond).toHaveBeenCalledWith(
			expect.objectContaining({
				requestId: request.id,
				responseKind,
				resolvesRequest,
				body,
			}),
		);
	},
);

it.each(["question", "input"] as const)(
	"shows the reason and Decline effect on the summarized %s card in compact mode",
	async (kind) => {
		const request = {
			...preview.request,
			kind,
			subject: "When can the supplier deliver?",
			metadata: { reason: "You keep the delivery calendar." },
		};
		const presentation = decisionAnswerCopy(
			{
				version: 2,
				title: request.subject,
				body: "Your answer goes to the requester. It grants no access.",
				recommendation: "Review the request before you reply.",
			},
			request,
		);
		respond.mockResolvedValueOnce({ status: "recorded" });
		await mount(
			{ requestId: request.id },
			(client) =>
				client.setQueryData(
					workInteractionDetailQueryOptions(request.id).queryKey,
					detail(request),
				),
			{ presentation, confidence: null, preferences: { density: "compact" } },
		);

		expect(host.querySelector(".fd-face [data-why-me]")?.textContent).toContain(
			request.metadata.reason,
		);
		const effects = host.querySelector(".fd-face > .fd-outcomes-section");
		expect(effects?.textContent).toContain("Answer");
		expect(effects?.textContent).toContain(
			"DeclineCloses this request and records that you declined.",
		);
		expect(host.textContent).not.toMatch(/\baccess\b/i);
		expect(respond).not.toHaveBeenCalled();
		const decline = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Decline",
		)!;
		await act(async () => decline.click());
		expect(respond).toHaveBeenCalledWith(
			expect.objectContaining({
				requestId: request.id,
				resolvesRequest: true,
				metadata: expect.objectContaining({ decisionChoice: "reject" }),
			}),
		);
	},
);

it.each<{
	responseKind: "answer" | "handoff_declined";
	body: string;
	metadata: Record<string, string>;
	status: string;
	choice?: string;
}>([
	{
		responseKind: "answer",
		body: "Use recycled cardstock.",
		metadata: { cardAction: "paper" },
		status: "Answered",
		choice: "Paper badges",
	},
	{
		responseKind: "handoff_declined",
		body: "No.",
		metadata: {},
		status: "Declined",
	},
	{
		responseKind: "answer",
		body: "No / Not needed.",
		metadata: { decisionChoice: "reject" },
		status: "Declined",
	},
	{
		responseKind: "answer",
		body: "Friday works.\nPlease use the south entrance.",
		metadata: { cardAction: "answer" },
		status: "Answered",
	},
])(
	"shows the saved $body response and its author and time on the card",
	async ({ responseKind, body, metadata, status, choice }) => {
		const answeredAt = "2026-10-18T09:00:00Z";
		const request = {
			...preview.request,
			state: "resolved" as const,
			resolvedAt: answeredAt,
			metadata: {
				decisionCard: {
					options: [
						{
							id: "paper",
							label: "Paper badges",
							body: "Use recycled cardstock.",
						},
						{ id: "metal", label: "Metal badges", body: "Use stamped metal." },
					],
				},
			},
		};
		await mount({ requestId: request.id }, (client) =>
			client.setQueryData(
				workInteractionDetailQueryOptions(request.id).queryKey,
				{
					...detail(request),
					effectiveState: "resolved",
					canRespond: false,
					resolvingResponse: {
						id: "33333333-3333-4333-8333-333333333333",
						requestId: request.id,
						responseKind,
						body,
						metadata,
						artifactRef: null,
						artifactVersion: null,
						artifactDigest: null,
						resolvesRequest: true,
						respondedAt: answeredAt,
						respondedByType: "user",
						respondedById: "fictional-person",
						respondedBySessionId: null,
					},
				},
			),
		);
		const outcome = host.querySelector("[data-decision-outcome]");
		expect(outcome?.querySelector("strong")?.textContent).toBe(status);
		expect(outcome?.textContent).toContain(body);
		if (choice) expect(outcome?.textContent).toContain(choice);
		expect(outcome?.textContent).toContain("By Morgan");
		const time = outcome?.querySelector("time");
		expect(time?.dateTime).toBe(answeredAt);
		expect(time?.textContent).toContain("2026");
	},
);

it("explains the scope of a pending personal access approval and sends the existing handoff response", async () => {
	const request = {
		...preview.request,
		subject: "Researcher requests connection access",
		prompt:
			"Researcher needs your permission to use your personal Mail connection.",
		kind: "handoff" as const,
		creatorType: "system" as const,
		creatorId: "tedix",
		metadata: {
			connectionAccess: {
				scope: "user",
				providerId: "fictional-mail",
				organizationId: preview.request.orgId,
				ownerUserId: preview.request.requestedFromId,
				tediId: "33333333-3333-4333-8333-333333333333",
			},
		},
	};
	respond.mockResolvedValueOnce({ status: "recorded" });
	await mount({ requestId: request.id }, (client) =>
		client.setQueryData(
			workInteractionDetailQueryOptions(request.id).queryKey,
			detail(request),
		),
	);
	expect(actionLabels()).toContain("Approve access");
	expect(actionLabels()).toContain("Decline access");
	expect(host.textContent).toContain("if their own restrictions allow it");
	expect(host.querySelector("[data-recommended]")?.textContent).toBe(
		"Decline access · Recommended",
	);
	expect(host.textContent).not.toContain("It grants no access");
	const approve = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
		(button) => button.textContent === "Approve access",
	)!;
	await act(async () => approve.click());
	expect(respond).toHaveBeenCalledWith(
		expect.objectContaining({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "handoff_accepted",
			resolvesRequest: true,
		}),
	);
});

it("shows an accessible skeleton while reading the full request for a preview", async () => {
	await mount({ requestId: preview.request.id, preview });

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
	{ kind: "a string", metadata: "x" },
	{ kind: "an array", metadata: [] },
	{
		kind: "options that repeat an ID",
		metadata: {
			decisionCard: {
				recommendedOptionId: "delivery",
				options: [
					{ id: "delivery", label: "Accept Tuesday" },
					{ id: "delivery", label: "Ask for Friday" },
				],
			},
		},
	},
])(
	"shows the default actions when metadata is invalid ($kind)",
	async ({ metadata }) => {
		const request = { ...preview.request, metadata };
		await mount({ requestId: request.id }, (client) =>
			// Seed the raw payload to exercise metadata that violates the API type.
			client.setQueryData<unknown>(
				workInteractionDetailQueryOptions(request.id).queryKey,
				detail(request),
			),
		);

		const labels = actionLabels();
		expect(labels).toContain("Answer");
		expect(labels).toContain("Decline");
		expect(labels).not.toContain("Accept Tuesday");
		expect(labels).not.toContain("Ask for Friday");
	},
);

it("shows request wording on a failed send and lets the person retry", async () => {
	const request = {
		...preview.request,
		kind: "coordination" as const,
		workItemId: "33333333-3333-4333-8333-333333333333",
		requestedFromType: "tedi" as const,
		requestedFromId: "steward",
	};
	routeOwnershipRequest
		.mockRejectedValueOnce(new TypeError("Failed to fetch"))
		.mockResolvedValueOnce({
			...request,
			version: 4,
			requestedFromType: "user",
			requestedFromId: "admin",
			metadata: { ownershipRoute: { recipientName: "Avery Admin" } },
		});
	await mount({ requestId: request.id }, (client) =>
		client.setQueryData(
			workInteractionDetailQueryOptions(request.id).queryKey,
			detail(request, {
				canRespond: false,
				canCancel: true,
				ownershipRecipients: [{ id: "admin", label: "Avery Admin" }],
			}),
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

it.each(["handoff", "question"] as const)(
	"keeps an unknown %s reply separate from a grant, even with saved advice",
	async (kind) => {
		const request = {
			...preview.request,
			kind,
			metadata: {
				source: "work-run-block",
				cardPresentation: {
					version: 2,
					effectStatus: "unknown",
					recommendedIntent: "approve",
					title: "Grant reporting access?",
					body: "Yes grants access at no cost.",
					recommendation: "Yes: the team needs these figures.",
				},
			},
		};
		await mount({ requestId: request.id }, (client) =>
			client.setQueryData(
				workInteractionDetailQueryOptions(request.id).queryKey,
				detail(request),
			),
		);
		expect(host.textContent).toContain(request.prompt);
		expect(host.textContent).toContain("Your answer goes to the waiting task.");
		expect(host.textContent).not.toContain("grants no access");
		expect(host.textContent).toContain("unknown");
		expect(
			host.querySelector("[data-highlighted],[data-suggested]"),
		).toBeNull();
		expect(host.textContent).not.toMatch(
			/Grant reporting|Yes grants|Yes:|Yes, start/,
		);
	},
);
it("opens the original lane ask instead of offering a misleading Yes", async () => {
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
	await mount({ requestId: request.id }, (client) =>
		client.setQueryData(
			workInteractionDetailQueryOptions(request.id).queryKey,
			detail(request),
		),
	);
	expect(
		host.querySelector(
			'a[href="/work/interactions/33333333-3333-4333-8333-333333333333"]',
		)?.textContent,
	).toBe("Open original request");
	const labels = actionLabels();
	for (const label of ["Yes", "Answer", "No / Not needed"])
		expect(labels).not.toContain(label);
	expect(host.querySelector("textarea")).toBeNull();
	expect(host.textContent).not.toContain("Grants access and resumes testing.");
});

it("exposes row review toggle state and distinguishes correction inputs for repeated labels", async () => {
	await mount({
		requestId: preview.request.id,
		preview: {
			...preview,
			latestDraft: null,
			request: {
				...preview.request,
				metadata: {
					schema: "tedix.row-review.v1",
					rowReview: {
						sheet: {
							outputId: preview.request.id,
							title: "Orders",
							revision: 1,
						},
						columns: { status: "Status", correction: "Correction" },
						rows: [
							{ row: 3, label: "Supplier", proposal: "Tuesday" },
							{ row: 8, label: "Supplier", proposal: "Friday" },
						],
					},
				},
			},
		},
	});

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
	const options = workInteractionDetailQueryOptions(preview.request.id);
	const data = detail(preview.request, { latestDraft: null });
	await mount({ requestId: preview.request.id, preview }, (client) => {
		client.setQueryData(options.queryKey, data);
		// The linked-decisions panel loads separately; its own failure is not
		// this refresh's alert.
		client.setQueryData(
			osQuery.decisionGraph.getContext.queryOptions({
				input: { cardId: preview.request.id, maxHops: 4 },
			}).queryKey,
			{ context: { chain: [] }, explanation: "No linked decisions." } as never,
		);
	});
	const answer = host.querySelector("textarea")!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(answer, "Friday works");
		answer.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const refetch = (queryFn: () => Promise<typeof data>) =>
		act(async () => {
			await client
				.fetchQuery({ ...options, retry: false, staleTime: 0, queryFn })
				.catch(() => {});
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
	await refetch(async () => {
		throw new Error("backend slow");
	});
	expect(client.getQueryData(options.queryKey)).toEqual(data);
	expect(host.textContent).toContain(preview.request.subject);
	expect(host.querySelector("textarea")).toBe(answer);
	expect(answer.value).toBe("Friday works");
	expect(host.querySelectorAll('[role="alert"]')).toHaveLength(0);
	expect(host.textContent).toContain("Some items couldn't load");
	await refetch(async () => data);
	expect(host.textContent).not.toContain("couldn't load");
});
