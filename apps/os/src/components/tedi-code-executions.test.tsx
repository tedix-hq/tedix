import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	reject: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tedis: {
			listTediCodeExecutions: mocks.list,
			getTediCodeExecution: vi.fn(),
			approveTediCodeExecution: vi.fn(),
			rejectTediCodeExecution: mocks.reject,
		},
	},
}));
import { TediCodeExecutions } from "./tedi-code-executions";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("rejects the pending action of a paused execution", async () => {
	mocks.list.mockResolvedValue({
		executions: [
			{
				id: "exec_1_a",
				code: "send()",
				status: "paused",
				log: [
					{
						seq: 3,
						connector: "gmail",
						method: "send",
						args: {},
						requiresApproval: true,
						state: "pending",
					},
				],
				createdAt: 1,
				updatedAt: 2,
			},
		],
	});
	mocks.reject.mockResolvedValue({
		ok: true,
		execution_id: "exec_1_a",
		seq: 3,
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TediCodeExecutions tediId="00000000-0000-4000-8000-000000000001" />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.textContent).toContain("Waiting for approval");
		});
		expect(mocks.list).toHaveBeenCalled();
		const reject = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Reject",
		)!;
		await act(async () => reject.click());
		expect(mocks.reject).toHaveBeenCalledExactlyOnceWith({
			tediId: "00000000-0000-4000-8000-000000000001",
			executionId: "exec_1_a",
			seq: 3,
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
