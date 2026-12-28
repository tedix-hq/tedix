import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	get: vi.fn(),
	approve: vi.fn(),
	reject: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tedis: {
			listTediCodeExecutions: mocks.list,
			getTediCodeExecution: mocks.get,
			approveTediCodeExecution: mocks.approve,
			rejectTediCodeExecution: mocks.reject,
		},
	},
}));
vi.mock("@/lib/tedi-permissions", () => ({ useCanManageTedis: () => true }));
import { TediCodeExecutions } from "./tedi-code-executions";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI = "00000000-0000-4000-8000-000000000001";
const waitingOn = (seq: number) => ({
	id: "exec_1_a",
	code: "send()",
	status: "paused",
	log: [
		{
			seq,
			connector: "mcp",
			method: "call_tool",
			args: { callable: "gmail_send" },
			requiresApproval: true,
			state: "pending",
		},
	],
	createdAt: 1,
	updatedAt: 2,
});

it("rejects the action shown and never approves a different one", async () => {
	mocks.list.mockResolvedValue({ executions: [waitingOn(3)] });
	mocks.get.mockResolvedValue(waitingOn(5));
	mocks.reject.mockResolvedValue({ ok: true });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const click = async (label: string) => {
		const button = [...host.querySelectorAll("button")].find(
			(item) => item.textContent === label,
		)!;
		await act(async () => button.click());
	};
	const shows = (text: string) =>
		vi.waitFor(async () => {
			await act(async () => {});
			expect(host.textContent).toContain(text);
		});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TediCodeExecutions tediId={TEDI} />
				</QueryClientProvider>,
			),
		);
		await shows("Waiting for approval");
		expect(host.textContent).toContain("gmail_send");

		await click("Approve");
		await shows("This code has moved on");
		expect(mocks.approve).not.toHaveBeenCalled();

		mocks.list.mockResolvedValue({
			executions: [{ ...waitingOn(3), status: "rejected" }],
		});
		await click("Reject");
		await shows("Rejected");
		expect(mocks.reject).toHaveBeenCalledExactlyOnceWith({
			tediId: TEDI,
			executionId: "exec_1_a",
			seq: 3,
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
