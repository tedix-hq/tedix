import { nativeThreads } from "@tedix/api-contract/utils/session-destinations";
import {
	homeBrowserActivity,
	workspaceBrowserActivity,
} from "@/lib/browser-activity";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { machineActionsFromEvents } from "@/lib/machine-activity";
import { MachineActivity } from "./machine-activity";
import { MachineToolCallHistoryPanel } from "./machine-tool-call-history-panel";

const listToolCalls = vi.hoisted(() => vi.fn());
const readToolCall = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "machines"
					? { listToolCalls, readToolCall }
					: Reflect.get(target, key),
		}),
	};
});

vi.mock("@/lib/use-tedi-names", () => ({ useTediNames: () => ({}) }));

const events = [
	{
		kind: "tool.started",
		toolCallId: "c1",
		payload: {
			name: "run_machine_command",
			arguments: { machine: "Studio", command: "bun test" },
		},
	},
	{
		kind: "tool.completed",
		toolCallId: "c1",
		payload: {
			name: "run_machine_command",
			resultPreview: {
				kind: "machine_tool_result",
				machine: "Studio",
				tool: "run_command",
				status: "expired",
				error: "Studio is offline or asleep, so nothing ran.",
				offerLabel: "Run on a cloud computer",
				offerTask: "bun test",
			},
		},
	},
];

it("reads escaped backslashes and drops only an escape the cut left unfinished", () => {
	const target = (preview: string) =>
		machineActionsFromEvents([
			{
				kind: "tool.started",
				toolCallId: "c1",
				payload: {
					name: "run_machine_command",
					arguments: { truncated: true, preview },
				},
			},
		])[0]?.target;
	expect(target(String.raw`{"command":"a\nb\\"`)).toBe("a b\\");
	expect(target(String.raw`{"command":"a\nb\\\u00`)).toBe("a b\\");
});

it("counts commands that exited non-zero in the collapsed failed badge", async () => {
	const command = (key: string, exitCode: number) => ({
		key,
		kind: "command" as const,
		target: `cmd ${key}`,
		machine: "Studio",
		status: "done" as const,
		text: "",
		cut: false,
		error: null,
		exitCode,
		change: null,
		callId: null,
	});
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	await act(async () =>
		root.render(
			<ul>
				<MachineActivity actions={[command("a", 1), command("b", 1)]} />
			</ul>,
		),
	);
	expect(host.textContent).toContain("2 failed");
	await act(async () => root.unmount());
});

it("sends an offline machine's command to a cloud computer once", async () => {
	const actions = machineActionsFromEvents(events);
	const onRunInCloud = vi.fn();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	await act(async () =>
		root.render(
			<ul>
				<MachineActivity actions={actions} onRunInCloud={onRunInCloud} />
			</ul>,
		),
	);
	const button = host.querySelector<HTMLButtonElement>(
		'[data-slot="cloud-computer-offer"] button',
	);
	await act(async () => button?.click());
	expect(onRunInCloud).toHaveBeenCalledExactlyOnceWith("bun test", "Studio");
	expect(host.querySelector('[data-slot="cloud-computer-offer"]')).toBeNull();
	await act(async () => root.unmount());
});

it("retries failed history reads and links a focusable row to its expanded detail", async () => {
	listToolCalls.mockRejectedValueOnce(new Error("Machine calls failed"));
	listToolCalls.mockResolvedValueOnce({
		calls: [
			{
				callId: "570a913a-4be4-4564-baf7-fc58617ad024",
				machine: "Studio",
				tool: "run_command",
				input: { command: "bun test" },
				status: "failed",
				resultChars: 42,
				requestedBy: { type: "user", id: "test-user" },
				createdAt: "2026-01-01T00:00:00.000Z",
				error: "Studio is offline",
			},
		],
	});
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MachineToolCallHistoryPanel
						search={{ kind: "all", caller: "" }}
						onSearchChange={vi.fn()}
					/>
				</QueryClientProvider>,
			),
		);
		const retry = await vi.waitFor(async () => {
			await act(async () => {});
			const button = [...host.querySelectorAll("button")].find(
				(button) => button.textContent === "Try again",
			);
			expect(button).toBeDefined();
			return button;
		});
		await act(async () => retry?.click());
		const row = await vi.waitFor(async () => {
			await act(async () => {});
			const button = host.querySelector<HTMLButtonElement>(
				'[data-slot="machine-call"] > button',
			);
			if (!button) throw new Error("Machine call row did not render");
			return button;
		});
		row.focus();
		expect(document.activeElement).toBe(row);
		expect(row.getAttribute("aria-expanded")).toBe("false");

		await act(async () => row.click());
		expect(row.getAttribute("aria-expanded")).toBe("true");
		const detail = document.getElementById(
			row.getAttribute("aria-controls") ?? "",
		);
		expect(detail?.textContent).toContain("Studio is offline");
		const reason =
			"Only the caller or an organization admin can read this result.";
		readToolCall.mockRejectedValueOnce({ code: "FORBIDDEN", message: reason });
		await act(async () => detail?.querySelector("button")?.click());
		expect(detail?.textContent).toContain(reason);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("keeps typed secrets, raw results and private address parts out of both chat histories", () => {
	const at = "2026-12-01T10:00:00Z";
	const start = {
		createdAt: at,
		kind: "tool.started",
		id: "a.started",
		payload: {
			name: "use_machine_browser",
			arguments: {
				machine: "Mac",
				request: {
					action: "open",
					url: "https://user:secret@example.com/private?token=secret#secret",
				},
			},
		},
	};
	const entries = homeBrowserActivity([
		start,
		{
			createdAt: at,
			id: "a.completed",
			kind: "tool.completed",
			payload: {
				name: "use_machine_browser",
				resultPreview: {
					status: "done",
					result:
						'<<<external_machine_tool>>>\n{"tab":"tab1","origin":"https://example.com"}\n<<<end_external_machine_tool>>>',
				},
			},
		},
		{
			...start,
			id: "b.started",
			payload: {
				name: "use_machine_browser",
				arguments: {
					machine: "Mac",
					request: {
						action: "type",
						tab: "tab1",
						text: "secret",
						target: "secret",
					},
				},
			},
		},
	]);
	expect(entries.map((e) => [e.site, e.status])).toEqual([
		["example.com", "ok"],
		["example.com", "running"],
	]);
	const step = {
		stepId: "s",
		startedAt: at,
		finishedAt: at,
		kind: "tool" as const,
		status: "ok" as const,
		label: "secret",
		tool: "tedi.call",
		result: '{"status":"ok","result":"secret"}',
	};
	const cloud = workspaceBrowserActivity([
		{
			turnId: "t",
			steps: [
				{
					...step,
					input: {
						tool: "use_signed_in_site",
						args: {
							action: "type",
							site: "example.org",
							selector: "#secret",
							text: "secret",
						},
					},
				},
			],
		},
	]);
	expect(cloud[0]).toMatchObject({
		site: "example.org",
		browser: "Cloud",
		action: "Typed into a field",
	});
	expect(JSON.stringify([...entries, ...cloud])).not.toMatch(
		/secret|private|user:/,
	);
});

it("restricts job handoffs to recognized session addresses in receipts", async () => {
	const { jobDestination } = await import("./job-progress");
	const destination = (sessionUrl: string) =>
		jobDestination("Exit code 0\n" + JSON.stringify({ sessionUrl }));
	expect(destination("https://chatgpt.com/c/abc")?.name).toBe("ChatGPT");
	expect(destination("https://claude.ai/chat/a")?.name).toBe("Claude");
	const id = "00000000-0000-4000-8000-000000000145";
	for (const [link, name] of [
		[`claude://resume?session=${id}`, "Claude"],
		[`codex://threads/${id}`, "ChatGPT"],
		["opencode://session/ses_abc", "OpenCode"],
	] as const)
		expect(destination(link)?.name).toBe(name);
	expect(destination("codex://threads/new?prompt=run")).toBeUndefined();
	expect(destination(nativeThreads.t3.address("env", "mcp:abc"))?.name).toBe(
		nativeThreads.t3.name,
	);
	expect(destination("file:///tmp/report")).toBeUndefined();
	expect(destination("https://chatgpt.com.evil.example/c/abc")).toBeUndefined();
	expect(
		jobDestination('{"reply":"https://chatgpt.com/c/abc"}'),
	).toBeUndefined();
});

it("keeps a single progress card for repeated workspace receipts", async () => {
	const { workspaceJobs } = await import("./job-progress");
	const step = {
		stepId: "one",
		label: "Run",
		kind: "tool" as const,
		tool: "machine.call",
		status: "ok" as const,
		startedAt: "",
		finishedAt: null,
		input: { summaryLabel: "Export" },
		result: JSON.stringify({
			tool: "run_command",
			callId: "job",
			machine: "Mac",
			status: "claimed",
		}),
	};
	const jobs = workspaceJobs([step, step, { ...step, result: "{" }]);
	expect([...jobs.values()]).toMatchObject([
		{ callId: "job", title: "Export" },
	]);
});

it("shows the finished job and its link after one failed status read", async () => {
	const { JobProgress } = await import("./job-progress");
	vi.useFakeTimers();
	const host = document.createElement("div");
	const root = createRoot(host);
	const load = vi
		.fn()
		.mockRejectedValueOnce(new Error("503"))
		.mockResolvedValue({
			status: "done",
			result: 'Exit code 0\n{"sessionUrl":"opencode://session/ses_abc"}',
		});
	const action = {
		callId: "job",
		kind: "command" as const,
		machine: "Mac",
		target: "",
		error: null,
		text: "",
		status: "claimed",
	};
	try {
		await act(async () =>
			root.render(<JobProgress action={action} load={load} />),
		);
		expect(host.textContent).toContain("Status unavailable");
		await act(async () => vi.advanceTimersByTimeAsync(5000));
		expect(host.textContent).toContain("Completed");
		expect(host.querySelector("a")?.getAttribute("href")).toBe(
			"opencode://session/ses_abc",
		);
	} finally {
		await act(async () => root.unmount());
		vi.useRealTimers();
	}
});
