import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	getSetup: vi.fn(),
	getContext: vi.fn(),
	listBehaviorChecks: vi.fn(),
	listBehaviorCheckRuns: vi.fn(),
	getBehaviorCheckRun: vi.fn(),
	inspectRuntimeRecovery: vi.fn(),
	listAgentRuns: vi.fn(),
	listSessionStates: vi.fn(),
	updateSessionState: vi.fn(),
	deleteSessions: vi.fn(),
	listArtifacts: vi.fn(),
	getArtifact: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		workItems: { listAgentRuns: api.listAgentRuns },
		userSettings: { getContext: api.getContext },
		tenantBehavioralEvals: {
			list: api.listBehaviorChecks,
			listRuns: api.listBehaviorCheckRuns,
			getRun: api.getBehaviorCheckRun,
		},
		tedis: {
			getSetup: api.getSetup,
			inspectRuntimeRecovery: api.inspectRuntimeRecovery,
			listSessionStates: api.listSessionStates,
			updateSessionState: api.updateSessionState,
			deleteSessions: api.deleteSessions,
		},
		cognitiveRuntime: {
			listArtifacts: api.listArtifacts,
			getArtifact: api.getArtifact,
		},
	},
}));
const authority = vi.hoisted(() => ({ permissions: ["platform:admin"] }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority } }),
}));
beforeEach(() => {
	authority.permissions = ["platform:admin", "tedis:update"];
});
vi.mock("@/components/kumo/link-provider", () => ({
	OsRouterLink: ({
		to,
		params,
		search,
		children,
	}: {
		to: string;
		params?: Record<string, string>;
		search?: Record<string, string>;
		children?: ReactNode;
	}) => (
		<a
			href={
				to.replace(/\$(\w+)/g, (_, key: string) => params?.[key] ?? "") +
				(search?.conversation ? `?conversation=${search.conversation}` : "")
			}
		>
			{children}
		</a>
	),
}));

import { TediAgentRuns } from "./tedi-agent-runs";
import { TediArtifacts } from "./tedi-artifacts";
import { TediBehaviorChecks } from "./tedi-behavior-checks";
import { TediRecoveryDiagnostic } from "./tedi-recovery-diagnostic";
import { TediSessions } from "./tedi-sessions";
import { TediSetupChecklist } from "./tedi-setup";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI_ID = "00000000-0000-4000-8000-000000000001";
const RUN_ID = "00000000-0000-4000-8000-0000000000aa";
const CHAT_ID = "ws:00000000-0000-4000-8000-0000000000bb:conv-1";
const planning = {
	sessionKey: "agent:main:planning",
	title: "Planning",
	pinnedAt: null,
};
const pinnedAt = "2026-12-10T12:00:00.000Z";

function button(host: ParentNode, label: string) {
	return [...host.querySelectorAll("button")].find(
		(item) => item.textContent === label,
	);
}

async function render(ui: ReactNode) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	onTestFinished(() => {
		act(() => root.unmount());
		client.clear();
		host.remove();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>{ui}</QueryClientProvider>,
		),
	);
	return host;
}

it("names an ungraded behavior test and keeps its saved diagnostics under Advanced", async () => {
	const run = {
		id: RUN_ID,
		status: "failed",
		passed: null,
		updatedAt: pinnedAt,
		lastAdvanceError: "No terminal event",
		lastAdvanceErrorPhase: "evidence",
	};
	api.getContext.mockResolvedValue({ organization: { id: "org" } });
	api.listBehaviorChecks.mockResolvedValue([
		{ id: "check", tediId: TEDI_ID, name: "Inbox checks", createdAt: pinnedAt },
	]);
	api.listBehaviorCheckRuns.mockResolvedValue([run]);
	api.getBehaviorCheckRun.mockResolvedValue({
		run,
		caseRuns: [
			{
				id: "case",
				caseId: "read_calendar",
				status: "failed",
				selectedRoute: "kernel_route",
				error: "Stream closed early",
			},
		],
		assertionResults: [],
	});

	const host = await render(<TediBehaviorChecks tediId={TEDI_ID} />);
	await vi.waitFor(() => expect(button(host, "Details")).toBeDefined());
	await act(async () => button(host, "Details")!.click());
	await vi.waitFor(() =>
		expect(host.textContent).toContain("Read calendar: Failed"),
	);
	for (const diagnostic of [
		"read_calendar",
		"kernel_route",
		"Stream closed early",
		"evidence",
		"No terminal event",
	]) {
		expect(host.textContent).not.toContain(diagnostic);
	}

	await act(async () => button(host, "Advanced: run error")!.click());
	expect(host.textContent).toContain("Failed step: evidence");
	expect(host.textContent).toContain("No terminal event");

	await act(async () => button(host, "Advanced")!.click());
	expect(host.textContent).toContain("Case ID: read_calendar");
	expect(host.textContent).toContain("Selected route: kernel_route");
	expect(host.textContent).toContain("Stream closed early");
});

it("shows setup row details and capabilities without printing the requirement ID", async () => {
	const requirementId = "connection:calendar:read";
	api.getSetup.mockResolvedValue({
		tediId: TEDI_ID,
		observedAt: "2026-12-10T12:00:00.000Z",
		items: [
			{
				id: requirementId,
				kind: "connection",
				state: "ready",
				label: "Calendar",
				detail: "Calendar access is configured.",
				href: "/admin/connections",
				capabilities: [
					{
						id: "calendar-read",
						label: "Read events",
						requiredScopes: [],
						state: "connected",
						setupUrl: "/admin/connections",
						verified: true,
					},
				],
			},
		],
	});
	const host = await render(<TediSetupChecklist tediId={TEDI_ID} />);
	const diagnostics = () => button(host, "Show everything that was checked");
	await vi.waitFor(() => expect(diagnostics()).toBeDefined());
	expect(host.textContent).not.toContain(requirementId);
	await act(async () => diagnostics()?.click());
	const row = host.querySelector('a[href="/admin/connections"]')?.closest("li");
	expect(row?.textContent).toContain("Calendar access is configured.");
	expect(row?.textContent).toContain("Read events");
	expect(host.textContent).not.toContain(requirementId);
});

it("shows loading rows, then an empty state with a next action for each section", async () => {
	const pending = Promise.withResolvers<void>();
	api.listAgentRuns.mockReturnValue(
		pending.promise.then(() => ({ runs: [], windowDays: 7 })),
	);
	api.listSessionStates.mockReturnValue(
		pending.promise.then(() => ({ states: [] })),
	);
	api.listArtifacts.mockReturnValue(
		pending.promise.then(() => ({ artifacts: [] })),
	);
	const host = await render(
		<>
			<TediAgentRuns tediId={TEDI_ID} />
			<TediSessions tediId={TEDI_ID} />
			<TediArtifacts tediId={TEDI_ID} />
		</>,
	);
	const sections = ["Runs", "Sessions", "Saved results"].map((label) => {
		const section = host.querySelector(`section[aria-label="${label}"]`)!;
		expect(
			section.querySelector(
				`[role="status"][aria-label="Loading ${label.toLowerCase()}"]`,
			),
		).not.toBeNull();
		return { section, label };
	});
	await act(async () => pending.resolve());
	await vi.waitFor(() => {
		for (const { section, label } of sections) {
			expect(section.textContent).toContain(`No ${label.toLowerCase()} yet`);
			expect(section.querySelector('a[href="/chat"]')?.textContent).toBe(
				"Open chat",
			);
		}
	});
});

it("links an artifact to its run, keeps IDs and metadata under Advanced", async () => {
	const artifact = {
		id: "00000000-0000-4000-8000-0000000000cc",
		tediId: TEDI_ID,
		runId: RUN_ID,
		conversationId: CHAT_ID,
		kind: "document",
		name: "Report",
		sizeBytes: 1_258_291,
		createdAt: "2026-12-10T12:00:00.000Z",
		metadata: { secretKey: "value" },
	};
	api.listArtifacts.mockResolvedValue({ artifacts: [artifact] });
	api.getArtifact.mockResolvedValue({ artifact });
	const host = await render(<TediArtifacts tediId={TEDI_ID} />);
	await vi.waitFor(() => expect(host.textContent).toContain("Report"));
	expect(host.querySelector(`a[href="/work/runs/${RUN_ID}"]`)).not.toBeNull();
	expect(host.textContent).not.toContain(RUN_ID);
	await act(async () => button(host, "Report")!.click());
	await vi.waitFor(() => expect(host.textContent).toContain("Kind: Document"));
	expect(host.textContent).toContain("Size: 1.2 MB");
	expect(button(host, "Advanced")?.getAttribute("aria-expanded")).toBe("false");
	expect(host.textContent).not.toContain("secretKey");
	await act(async () => button(host, "Advanced")!.click());
	for (const id of ["run", "chat"])
		expect(
			host.querySelector(`button[aria-label="Copy ${id} ID"]`),
		).not.toBeNull();
});

it("shows accessible pin status and copyable keys in read-only sessions", async () => {
	authority.permissions = ["tedis:read"];
	api.listSessionStates.mockResolvedValue({
		states: [
			{ sessionKey: "agent:main:abc123", title: null, pinnedAt: null },
			{ ...planning, pinnedAt },
		],
	});
	const host = await render(<TediSessions tediId={TEDI_ID} />);
	await vi.waitFor(() =>
		expect(host.textContent).toContain("Untitled session"),
	);
	expect(
		host.querySelector('button[aria-label="Copy session key"]'),
	).toBeNull();
	await act(async () => button(host, "Advanced: session keys")!.click());
	expect(
		host.querySelector('button[aria-label="Copy session key"]'),
	).not.toBeNull();
	for (const action of ["Rename", "Pin", "Delete"]) {
		expect(
			host.querySelector(
				`button[aria-label="${action} session Untitled session"]`,
			),
		).toBeNull();
	}
	expect(
		host.querySelector('button[aria-label="Unpin session Planning"]'),
	).toBeNull();
	const rows = [...host.querySelectorAll("li")];
	expect(
		rows.find((row) => row.textContent.includes("Planning"))?.textContent,
	).toContain("Pinned");
	expect(
		rows.find((row) => row.textContent.includes("Untitled session"))
			?.textContent,
	).not.toContain("Pinned");
});

it.each(["Pin", "Unpin"])(
	"shows a rejected %s on the affected session row without opening rename",
	async (action) => {
		authority.permissions = ["tedis:update"];
		const failure = `Could not ${action.toLowerCase()} session`;
		api.listSessionStates.mockResolvedValue({
			states: [
				{ ...planning, pinnedAt: action === "Unpin" ? pinnedAt : null },
				{ sessionKey: "agent:main:notes", title: "Notes", pinnedAt: null },
			],
		});
		api.updateSessionState.mockRejectedValueOnce(new Error(failure));
		const host = await render(<TediSessions tediId={TEDI_ID} />);
		const button = () =>
			host.querySelector<HTMLButtonElement>(
				`button[aria-label="${action} session Planning"]`,
			);
		await vi.waitFor(() => expect(button()).not.toBeNull());
		await act(async () => button()?.click());
		expect(api.updateSessionState).toHaveBeenLastCalledWith({
			tediId: TEDI_ID,
			sessionKey: planning.sessionKey,
			pinned: action === "Pin",
		});
		await vi.waitFor(() =>
			expect(
				button()?.closest("li")?.querySelector('[role="alert"]')?.textContent,
			).toBe(failure),
		);
		expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
		expect(host.querySelector("form")).toBeNull();
	},
);

it("shows a failed rename as an error inside the rename form", async () => {
	api.listSessionStates.mockResolvedValue({ states: [planning] });
	api.updateSessionState.mockRejectedValueOnce(
		new Error("Title is unavailable."),
	);
	const host = await render(<TediSessions tediId={TEDI_ID} />);
	const rename = () =>
		host.querySelector<HTMLButtonElement>(
			'button[aria-label="Rename session Planning"]',
		);
	await vi.waitFor(() => expect(rename()).not.toBeNull());
	await act(async () => rename()?.click());
	await act(async () =>
		host
			.querySelector<HTMLButtonElement>('form button[type="submit"]')
			?.click(),
	);
	await vi.waitFor(() =>
		expect(host.querySelector('form [role="alert"]')?.textContent).toBe(
			"Title is unavailable.",
		),
	);
});

it("shows a failed older-sessions preview as an error with fallback text", async () => {
	api.listSessionStates.mockResolvedValue({ states: [] });
	api.deleteSessions.mockRejectedValueOnce(new Error("Failed to fetch"));
	const host = await render(<TediSessions tediId={TEDI_ID} />);
	const group = host.querySelector('[aria-label="Delete older sessions"]')!;
	await act(async () => button(group, "Delete older sessions")!.click());
	await vi.waitFor(() =>
		expect(group.querySelector('[role="alert"]')?.textContent).toBe(
			"Could not count the older sessions.",
		),
	);
});

it("shows recovery error guidance and details, then retries the same inspection", async () => {
	const sessionKey = "agent:main:recovery";
	api.inspectRuntimeRecovery
		.mockRejectedValueOnce(
			Object.assign(new Error("Recovery read timed out"), {
				code: "TIMEOUT",
				data: { traceId: "recovery-trace" },
			}),
		)
		.mockResolvedValueOnce({
			ok: true,
			runtime: "pi",
			sessionKey,
			sampledAt: "2026-12-10T12:00:00.000Z",
			conversationId: "recovery-conversation",
			scheduling: "running",
			operation: null,
			tasks: [],
			submissions: [],
			taskCount: 0,
			submissionCount: 0,
			truncated: false,
		});
	const host = await render(<TediRecoveryDiagnostic tediId={TEDI_ID} />);
	const input = host.querySelector<HTMLInputElement>(
		'[aria-label="Exact session key"]',
	)!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(input, sessionKey);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => button(host, "Check session")!.click());
	await vi.waitFor(() => expect(button(host, "Try again")).toBeDefined());
	expect(host.textContent).toContain("This is taking longer than usual.");
	await act(async () => button(host, "Details")!.click());
	expect(host.textContent).toContain("Recovery read timed out");
	expect(host.textContent).toContain("Trace ID: recovery-trace");

	await act(async () => button(host, "Try again")!.click());
	await vi.waitFor(() =>
		expect(host.textContent).toContain("Scheduling: running"),
	);
	expect(api.inspectRuntimeRecovery.mock.calls.map(([input]) => input)).toEqual(
		[
			{ tediId: TEDI_ID, sessionKey },
			{ tediId: TEDI_ID, sessionKey },
		],
	);
});
