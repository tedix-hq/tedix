import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { retryWorkRead, workRetryDelay } from "@/lib/work-refresh";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { CardReviewConfigSchema } from "@tedix/api-contract/schemas/os-card-review";
import { cardsFromSheet } from "@tedix/api-contract/utils/card-review-sheet";
import { DECISION_DECK_EXAMPLES } from "../../dev/decision-deck-fixture";
import { cardsContent } from "../../dev/local-output-content";
import { CardFaceContext } from "./deck-presentation-context";
import { CardReviewApp } from "./card-review-app";
import { CardReviewBrowser } from "./card-review-browser";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			outputs: {
				list: vi.fn(),
				get: vi.fn(),
				setSheetRange: vi.fn(),
				history: vi.fn(),
			},
			schedules: { list: vi.fn(), runNow: vi.fn(), setPersonalAccess: vi.fn() },
		},
		personalResourceDelegations: { list: vi.fn() },
		learningFeedback: {
			model: vi.fn(),
			listInteractions: vi.fn().mockResolvedValue({ events: [] }),
			recordInteraction: vi.fn(),
			correct: vi.fn(),
		},
		userProfile: { getMine: vi.fn() },
		userSettings: { getContext: vi.fn(), getPreferences: vi.fn() },
		attention: { decideDeckCard: vi.fn() },
		osShares: {
			reviews: { getForGadget: vi.fn(), saveGadgetFeedback: vi.fn() },
		},
	},
}));
vi.mock("@/lib/orpc-error", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/orpc-error")>()),
	isConflictError: () => false,
}));
vi.mock("@/components/decision-learning-feedback", () => ({
	DecisionLearningFeedback: () => null,
}));
vi.mock("@/lib/webmcp/use-app-webmcp-tools", () => ({
	useAppWebMcpTools: () => {},
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
// The real retry rule decides; only the wait between attempts is shortened.
vi.mock("@/lib/work-refresh", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/work-refresh")>();
	return {
		...actual,
		workRetryDelay: () => 10,
	};
});

const outputId = "00000000-0000-4000-8000-000000000001";
const config = CardReviewConfigSchema.parse({
	version: 1,
	sources: [
		{
			label: "Practice",
			workspaceId: "00000000-0000-4000-8000-000000000002",
			cardSheetPrefix: "Practice cards",
			doIt: "approve",
			run: { skillId: "practice-rewrite" },
			columns: {
				number: "#",
				type: "Type",
				source: "Source",
				who: "Who",
				why: "Why",
				draft: "Draft",
				useful: "Useful?",
				reason: "Reason",
				done: "Did it?",
				action: "Action",
			},
		},
	],
});
const examples = DECISION_DECK_EXAMPLES.slice(0, 3);
function makeSheet() {
	if (cardsContent.kind !== "sheet")
		throw new Error("Expected card sheet fixture");
	return {
		...structuredClone(cardsContent),
		columns: [...cardsContent.columns, "Action"],
		rows: cardsContent.rows.map((row, index) => [
			...row.slice(0, 1),
			"opportunity",
			...row.slice(2),
			examples[index]!.proposal,
		]),
	};
}
let sheet = makeSheet();
let revision: number;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot> | undefined;
let client: QueryClient;
const detail = () => ({
	output: { id: outputId },
	currentRevision: { revision, content: structuredClone(sheet) },
});

beforeEach(() => {
	vi.resetAllMocks();
	localStorage.clear();
	sheet = makeSheet();
	revision = 1;
	vi.mocked(osApi.osWorkspaces.outputs.list).mockResolvedValue({
		items: [
			{
				id: outputId,
				kind: "sheet",
				status: "active",
				title: "Practice cards today",
				createdAt: new Date().toISOString(),
			},
		],
	} as never);
	vi.mocked(osApi.osWorkspaces.outputs.get).mockImplementation(
		async () => detail() as never,
	);
	vi.mocked(osApi.osWorkspaces.outputs.history).mockResolvedValue({
		revisions: [],
		pending: [],
		nextBeforeRevision: null,
	} as never);
	vi.mocked(osApi.userProfile.getMine).mockResolvedValue({
		id: "practice-viewer",
	} as never);
	vi.mocked(osApi.userSettings.getPreferences).mockResolvedValue({
		preferences: { timezone: "UTC" },
	} as never);
	vi.mocked(osApi.learningFeedback.model).mockResolvedValue({
		config: { enabled: false },
	} as never);
	vi.mocked(osApi.learningFeedback.recordInteraction).mockResolvedValue({
		event: { id: "practice-event" },
	} as never);
	vi.mocked(osApi.osWorkspaces.outputs.setSheetRange).mockImplementation(
		async (input) => {
			for (const [rowOffset, cells] of input.cells.entries()) {
				for (const [columnOffset, cell] of cells.entries()) {
					sheet.rows[input.startRow + rowOffset]![
						input.startColumn + columnOffset
					] = cell;
				}
			}
			revision += 1;
			return {
				output: { id: outputId },
				revision: detail().currentRevision,
			} as never;
		},
	);
	client = new QueryClient({
		defaultOptions: {
			queries: {
				retry: retryWorkRead,
				retryDelay: workRetryDelay,
				staleTime: Infinity,
				gcTime: Infinity,
			},
		},
	});
	host = document.createElement("div");
	document.body.append(host);
});
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	client.clear();
	host.remove();
	vi.useRealTimers();
	vi.restoreAllMocks();
	localStorage.clear();
});
async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
}
async function mount(
	reviewGadget?: { workspaceId: string; gadgetId: string },
	reviewConfig = config,
) {
	root ??= createRoot(host);
	await act(async () =>
		root!.render(
			<QueryClientProvider client={client}>
				<CardFaceContext value={{ presentation: null, confidence: null }}>
					<CardReviewApp
						config={reviewConfig}
						inDeck={!reviewGadget}
						reviewGadget={reviewGadget}
					/>
				</CardFaceContext>
			</QueryClientProvider>,
		),
	);
	for (let i = 0; i < 5; i++) await flush();
}
function button(label: string) {
	const found = [...host.querySelectorAll("button")].find(
		(node) => node.textContent?.trim() === label,
	);
	expect(found, label).toBeDefined();
	return found!;
}
async function click(label: string) {
	await act(async () => button(label).click());
	await flush();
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
function heading(index: number) {
	return host.querySelector(
		`section[aria-label="${examples[index]!.proposal}"]`,
	);
}
async function key(target: Element, value: string) {
	await act(async () =>
		target.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: value,
				bubbles: true,
				cancelable: true,
			}),
		),
	);
}
async function type(selector: string, value: string) {
	const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(
		selector,
	)!;
	expect(input).not.toBeNull();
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

async function startCardRun() {
	vi.mocked(osApi.osWorkspaces.schedules.list).mockResolvedValue({ items: [] });
	await mount(undefined, {
		...config,
		sources: [{ ...config.sources[0]!, doIt: "run_skill" }],
	});
	vi.mocked(osApi.osWorkspaces.schedules.runNow).mockResolvedValue({
		status: "started",
		runId: "practice-run",
	});
	vi.useFakeTimers();
	await act(async () => button(examples[0]!.proposal).click());
}

it("shows the Do it outcome after a failed sheet poll", async () => {
	await startCardRun();
	const read = vi.mocked(osApi.osWorkspaces.outputs.get);
	read.mockRejectedValueOnce(new Error("Sheet temporarily unavailable"));
	const before = read.mock.calls.length;
	await act(() => vi.advanceTimersByTimeAsync(400));
	expect(read).toHaveBeenCalledTimes(before + 1);
	expect(toast.error).not.toHaveBeenCalled();

	const outcome = "Draft is ready for review";
	sheet.rows[0]![sheet.columns.length] = outcome;
	sheet.columns.push("Result");
	revision += 1;
	await act(() => vi.advanceTimersByTimeAsync(2_500));
	expect(read).toHaveBeenCalledTimes(before + 2);
	expect(toast.success).toHaveBeenCalledWith(
		`${examples[0]!.proposal}: ${outcome}`,
	);
});

it("stops polling when Card Review closes during a sheet read", async () => {
	await startCardRun();
	const read = vi.mocked(osApi.osWorkspaces.outputs.get);
	const pending =
		Promise.withResolvers<
			Awaited<ReturnType<typeof osApi.osWorkspaces.outputs.get>>
		>();
	read.mockReturnValueOnce(pending.promise);
	const before = read.mock.calls.length;
	await act(() => vi.advanceTimersByTimeAsync(400));
	expect(read).toHaveBeenCalledTimes(before + 1);

	act(() => root!.unmount());
	root = undefined;
	pending.resolve(detail() as never);
	await act(() => vi.advanceTimersByTimeAsync(5_000));
	expect(read).toHaveBeenCalledTimes(before + 1);
	expect(toast.success).not.toHaveBeenCalled();
	expect(toast.error).not.toHaveBeenCalled();
});

it("shows review feedback loading until the query resolves without a batch", async () => {
	const request = Promise.withResolvers<{ batch: null; feedback: [] }>();
	vi.mocked(osApi.osShares.reviews.getForGadget).mockReturnValue(
		request.promise,
	);
	await mount({
		workspaceId: config.sources[0]!.workspaceId,
		gadgetId: outputId,
	});

	const status = '[role="status"][aria-label="Loading review feedback"]';
	expect(host.querySelector(status)).not.toBeNull();

	request.resolve({ batch: null, feedback: [] });
	await flush();
	expect(host.querySelector(status)).toBeNull();
});

it("prevents another version history request while an older page loads", async () => {
	const olderPage =
		Promise.withResolvers<
			Awaited<ReturnType<typeof osApi.osWorkspaces.outputs.history>>
		>();
	const history = vi.mocked(osApi.osWorkspaces.outputs.history);
	history.mockImplementation(({ beforeRevision }) =>
		beforeRevision === 2
			? olderPage.promise
			: Promise.resolve({ revisions: [], pending: [], nextBeforeRevision: 2 }),
	);
	await mount();
	await click("Version history");
	await click("Load older versions");

	expect(button("Loading older versions…").disabled).toBe(true);
	await click("Loading older versions…");
	expect(
		history.mock.calls.filter(([input]) => input.beforeRevision === 2),
	).toHaveLength(1);

	olderPage.resolve({ revisions: [], pending: [], nextBeforeRevision: 1 });
	await flush();
	expect(button("Load older versions").disabled).toBe(false);
});

it("shows an empty state in the card browser when there are no cards", async () => {
	const onBack = vi.fn();
	const browserRoot = (root = createRoot(host));
	await act(async () =>
		browserRoot.render(
			<CardReviewBrowser cards={[]} sources={[]} onBack={onBack} />,
		),
	);

	const browser = host.querySelector('section[aria-label="Inspect all cards"]');
	expect(browser?.querySelector("h2")?.textContent).toBe("No cards yet");
	await click("Back to waiting");
	expect(onBack).toHaveBeenCalledOnce();
});

it("shows the re-score empty state when only a source without cards can replay", async () => {
	vi.mocked(osApi.userSettings.getContext).mockResolvedValue({
		authority: { permissions: ["tedis:update"] },
	} as never);
	const source = config.sources[0]!;
	const parsed = cardsFromSheet({
		source,
		sourceIndex: 0,
		outputId,
		sheetTitle: "Practice cards today",
		runCreatedAt: new Date().toISOString(),
		body: sheet,
	});
	if (!("cards" in parsed) || parsed.cards.length === 0)
		throw new Error("Expected practice cards");
	const replayableSource = {
		...source,
		label: "Replayable",
		cardSheetPrefix: "Replayable cards",
		replay: {
			skillId: "practice-rewrite",
			tediId: "00000000-0000-4000-8000-000000000003",
			columns: { url: "URL", title: "Title", text: "Source" },
		},
	};
	const browserRoot = (root = createRoot(host));
	await act(async () =>
		browserRoot.render(
			<QueryClientProvider client={client}>
				<CardReviewBrowser
					cards={parsed.cards}
					sources={[source, replayableSource]}
					onBack={vi.fn()}
				/>
			</QueryClientProvider>,
		),
	);
	await click("Re-score cards…");

	const panel = host.querySelector('section[aria-label="Re-score cards"]');
	expect(panel?.textContent).toContain(
		"None of these cards came from a workflow that can be re-run.",
	);
	expect(
		panel?.querySelector('[aria-label="Card sheet"], [role="checkbox"]'),
	).toBeNull();
	expect(panel?.textContent).not.toMatch(/Re-score these cards|0 selected/);
	await click("Back to all cards");
	expect(
		host.querySelector('section[aria-label="Inspect all cards"]'),
	).not.toBeNull();
});

describe("CardReviewApp decision saves", () => {
	it("retains the current card, unsent changes and feedback after a rejected save", async () => {
		vi.mocked(osApi.osWorkspaces.outputs.setSheetRange).mockRejectedValueOnce(
			new Error("Connection unavailable"),
		);
		await mount();
		await click("Ask for changes");
		await type(
			'textarea[aria-label="What should change?"]',
			"Please keep Friday as the delivery date.",
		);
		await chooseMenuItem("Give feedback");
		await flush();
		await type(
			'textarea[aria-label="Optional feedback"]',
			"Keep the original facts.",
		);
		await click("Useful");
		expect(heading(0)).not.toBeNull();
		expect(host.querySelector('[role="alert"]')?.textContent).toContain(
			"Connection unavailable",
		);
		expect(
			host.querySelector<HTMLTextAreaElement>(
				'textarea[aria-label="What should change?"]',
			)?.value,
		).toBe("Please keep Friday as the delivery date.");
		expect(host.textContent).toContain(String(sheet.rows[0]![5]));
		expect(
			host.querySelector<HTMLTextAreaElement>(
				'textarea[aria-label="Optional feedback"]',
			)?.value,
		).toBe("Keep the original facts.");
		expect(osApi.learningFeedback.recordInteraction).not.toHaveBeenCalled();
		await click("Useful");
		expect(heading(1)).not.toBeNull();
		expect(osApi.osWorkspaces.outputs.setSheetRange).toHaveBeenCalledTimes(2);
	});
	it("fences repeated decisions while a save is pending and advances only one card", async () => {
		const save = vi
			.mocked(osApi.osWorkspaces.outputs.setSheetRange)
			.getMockImplementation()!;
		let resolve!: () => void;
		vi.mocked(osApi.osWorkspaces.outputs.setSheetRange).mockImplementationOnce(
			async (input) => {
				await new Promise<void>((done) => {
					resolve = done;
				});
				return save(input);
			},
		);
		await mount();
		await key(heading(0)!, "y");
		await key(heading(0)!, "y");
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>('[data-decision-intent="reject"]')!
				.click(),
		);
		expect(osApi.osWorkspaces.outputs.setSheetRange).toHaveBeenCalledTimes(1);
		expect(heading(0)).not.toBeNull();
		await act(async () => resolve());
		await flush();
		expect(heading(1)).not.toBeNull();
		expect(heading(2)).toBeNull();
		expect(sheet.rows[1]![6]).toBe("");
	});
});
