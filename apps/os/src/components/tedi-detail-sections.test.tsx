import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	getSetup: vi.fn(),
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
import { TediRecoveryDiagnostic } from "./tedi-recovery-diagnostic";
import { TediSessions } from "./tedi-sessions";
import { TediSetupChecklist } from "./tedi-setup";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI_ID = "00000000-0000-4000-8000-000000000001";
const RUN_ID = "00000000-0000-4000-8000-0000000000aa";
const CHAT_ID = "ws:00000000-0000-4000-8000-0000000000bb:conv-1";

async function render(ui: ReactNode) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>{ui}</QueryClientProvider>,
		),
	);
	return {
		host,
		cleanup: () => {
			act(() => root.unmount());
			host.remove();
		},
	};
}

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
	const { host, cleanup } = await render(
		<TediSetupChecklist tediId={TEDI_ID} />,
	);
	try {
		const diagnostics = () =>
			[...host.querySelectorAll("button")].find(
				(button) => button.textContent === "View setup diagnostics",
			);
		await vi.waitFor(() => expect(diagnostics()).toBeDefined());
		expect(host.textContent).not.toContain(requirementId);
		await act(async () => diagnostics()?.click());
		const row = host
			.querySelector('a[href="/admin/connections"]')
			?.closest("li");
		expect(row?.querySelector("a")?.textContent).toBe("Calendar");
		expect(row?.textContent).toContain("Ready");
		expect(row?.textContent).toContain("Calendar access is configured.");
		expect(
			row?.querySelector('[aria-label="Connection capabilities"]')?.textContent,
		).toContain("Read events");
		expect(row?.textContent).not.toContain("Requirement ID");
		expect(row?.textContent).not.toContain(requirementId);
	} finally {
		cleanup();
	}
});

it("shows loading rows, then an empty state with a next action for each section", async () => {
	api.listAgentRuns.mockResolvedValue({ runs: [], windowDays: 7 });
	api.listSessionStates.mockResolvedValue({ states: [] });
	api.listArtifacts.mockResolvedValue({ artifacts: [] });
	const { host, cleanup } = await render(
		<>
			<TediAgentRuns tediId={TEDI_ID} />
			<TediSessions tediId={TEDI_ID} />
			<TediArtifacts tediId={TEDI_ID} />
		</>,
	);
	try {
		await vi.waitFor(() => {
			expect(host.textContent).toContain("No runs yet");
			expect(host.textContent).toContain("No sessions yet");
			expect(host.textContent).toContain("No artifacts yet");
		});
		expect(host.textContent).not.toContain("Loading");
		expect(
			[...host.querySelectorAll("a")].filter(
				(a) => a.textContent === "Open chat",
			),
		).toHaveLength(3);
	} finally {
		cleanup();
	}
});

it("shows skeleton rows while a section loads", async () => {
	api.listAgentRuns.mockReturnValue(new Promise(() => {}));
	api.listSessionStates.mockReturnValue(new Promise(() => {}));
	api.listArtifacts.mockReturnValue(new Promise(() => {}));
	const { host, cleanup } = await render(
		<>
			<TediAgentRuns tediId={TEDI_ID} />
			<TediSessions tediId={TEDI_ID} />
			<TediArtifacts tediId={TEDI_ID} />
		</>,
	);
	try {
		for (const label of ["runs", "sessions", "artifacts"]) {
			expect(
				host.querySelector(`[role="status"][aria-label="Loading ${label}"]`),
			).not.toBeNull();
		}
		expect(host.textContent).not.toContain("Loading");
	} finally {
		cleanup();
	}
});

it("links an artifact to its run, keeps IDs behind copy buttons and closes metadata", async () => {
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
	const { host, cleanup } = await render(<TediArtifacts tediId={TEDI_ID} />);
	try {
		await vi.waitFor(() => expect(host.textContent).toContain("Report"));
		expect(host.querySelector(`a[href="/work/runs/${RUN_ID}"]`)).not.toBeNull();
		expect(host.textContent).not.toContain(RUN_ID);
		expect(host.textContent).toContain("Document");

		const open = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Report",
		);
		await act(async () => open?.click());
		await vi.waitFor(() =>
			expect(
				host.querySelector('button[aria-label="Copy run ID"]'),
			).not.toBeNull(),
		);
		expect(host.textContent).toContain("Kind: Document");
		expect(host.textContent).toContain("Size: 1.2 MB");
		expect(
			host.querySelector('button[aria-label="Copy conversation ID"]'),
		).not.toBeNull();
		const trigger = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Metadata",
		);
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
		expect(host.textContent).not.toContain("secretKey");
	} finally {
		cleanup();
	}
});

it("shows accessible pin status and copy buttons in read-only sessions", async () => {
	authority.permissions = ["tedis:read"];
	api.listSessionStates.mockResolvedValue({
		states: [
			{ sessionKey: "agent:main:abc123", title: null, pinnedAt: null },
			{
				sessionKey: "agent:main:planning",
				title: "Planning",
				pinnedAt: "2026-12-10T12:00:00.000Z",
			},
		],
	});
	const { host, cleanup } = await render(<TediSessions tediId={TEDI_ID} />);
	try {
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Untitled session"),
		);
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
		const labels = [...host.querySelectorAll('li > [data-slot="text"]')];
		const pinnedLabel = labels.find((label) =>
			label.textContent?.includes("Planning"),
		);
		expect(pinnedLabel?.querySelector("svg[aria-hidden=true]")).not.toBeNull();
		expect(pinnedLabel?.querySelector(".sr-only")?.textContent).toBe("Pinned");
		expect(pinnedLabel?.textContent).not.toContain("📌");
		expect(labels.map((label) => label.textContent)).toContain(
			"Untitled session",
		);
	} finally {
		cleanup();
	}
});

it.each(["Pin", "Unpin"])(
	"shows a rejected %s on the affected session row without opening rename",
	async (action) => {
		authority.permissions = ["tedis:update"];
		const sessionKey = "agent:main:planning";
		const failure = `Could not ${action.toLowerCase()} session`;
		api.listSessionStates.mockResolvedValue({
			states: [
				{
					sessionKey,
					title: "Planning",
					pinnedAt: action === "Unpin" ? "2026-12-10T12:00:00.000Z" : null,
				},
				{ sessionKey: "agent:main:notes", title: "Notes", pinnedAt: null },
			],
		});
		api.updateSessionState.mockRejectedValueOnce(new Error(failure));
		const { host, cleanup } = await render(<TediSessions tediId={TEDI_ID} />);
		try {
			const button = () =>
				host.querySelector<HTMLButtonElement>(
					`button[aria-label="${action} session Planning"]`,
				);
			await vi.waitFor(() => expect(button()).not.toBeNull());
			await act(async () => button()?.click());
			expect(api.updateSessionState).toHaveBeenLastCalledWith({
				tediId: TEDI_ID,
				sessionKey,
				pinned: action === "Pin",
			});
			await vi.waitFor(() =>
				expect(
					button()?.closest("li")?.querySelector('[role="alert"]')?.textContent,
				).toBe(failure),
			);
			expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
			expect(host.querySelector("form")).toBeNull();
		} finally {
			cleanup();
		}
	},
);

it("shows a failed rename as an error inside the rename form", async () => {
	api.listSessionStates.mockResolvedValue({
		states: [
			{ sessionKey: "agent:main:planning", title: "Planning", pinnedAt: null },
		],
	});
	api.updateSessionState.mockRejectedValueOnce(
		new Error("Title is unavailable."),
	);
	const { host, cleanup } = await render(<TediSessions tediId={TEDI_ID} />);
	try {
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
			expect(
				host.querySelector('form [role="alert"] .text-kumo-danger')
					?.textContent,
			).toBe("Title is unavailable."),
		);
	} finally {
		cleanup();
	}
});

it("shows a failed older-sessions preview as an error with fallback text", async () => {
	api.listSessionStates.mockResolvedValue({ states: [] });
	api.deleteSessions.mockRejectedValueOnce(new Error("Failed to fetch"));
	const { host, cleanup } = await render(<TediSessions tediId={TEDI_ID} />);
	try {
		const group = host.querySelector('[aria-label="Delete older sessions"]');
		const preview = [...(group?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "Delete older sessions",
		);
		await act(async () => preview?.click());
		await vi.waitFor(() =>
			expect(
				group?.querySelector('[role="alert"] .text-kumo-danger')?.textContent,
			).toBe("Could not preview older sessions."),
		);
	} finally {
		cleanup();
	}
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
	const { host, cleanup } = await render(
		<TediRecoveryDiagnostic tediId={TEDI_ID} />,
	);
	const button = (label: string) =>
		[...host.querySelectorAll("button")].find(
			(item) => item.textContent === label,
		);
	try {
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
		await act(async () => button("Inspect recovery")!.click());
		await vi.waitFor(() => expect(button("Retry")).toBeDefined());
		expect(host.textContent).toContain("This is taking longer than usual.");
		await act(async () => button("Details")!.click());
		expect(host.textContent).toContain("Recovery read timed out");
		expect(host.textContent).toContain("Trace ID: recovery-trace");

		await act(async () => button("Retry")!.click());
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Scheduling: running"),
		);
		expect(
			api.inspectRuntimeRecovery.mock.calls.map(([input]) => input),
		).toEqual([
			{ tediId: TEDI_ID, sessionKey },
			{ tediId: TEDI_ID, sessionKey },
		]);
	} finally {
		cleanup();
	}
});
