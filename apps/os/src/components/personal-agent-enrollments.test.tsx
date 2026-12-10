import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { PersonalAgentEnrollments } from "./personal-agent-enrollments";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT = vi.hoisted(() => "22222222-2222-4222-8222-222222222222");
const mocks = vi.hoisted(() => ({
	enroll: vi.fn(),
	revoke: vi.fn(),
	list: [] as Record<string, unknown>[],
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		personalAgentInbound: { enroll: mocks.enroll, revoke: mocks.revoke },
	},
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: { personalAgentInbound: { list: { queryOptions: () => ({}) } } },
	osQueryKeys: { personalAgentEnrollments: () => ["personal-agents"] },
	projectListQueryOptions: () => ({ projects: true }),
}));
vi.mock("@tanstack/react-query", () => ({
	useQueryClient: () => ({ invalidateQueries: vi.fn() }),
	useQuery: (options: { projects?: boolean }) => ({
		isPending: false,
		isError: false,
		data: options.projects
			? {
					data: [
						{ id: PROJECT, name: "Alpha", status: "active", objectiveId: "o" },
					],
				}
			: mocks.list,
	}),
	useMutation: (options: {
		mutationFn: (input?: unknown) => Promise<unknown>;
		onSuccess?: (result: unknown) => Promise<void> | void;
	}) => ({
		isPending: false,
		isError: false,
		reset: () => {},
		mutate: async (input?: unknown) => {
			const result = await options.mutationFn(input);
			await options.onSuccess?.(result);
		},
	}),
}));

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	vi.clearAllMocks();
});

describe("PersonalAgentEnrollments", () => {
	it("enrolls with a one-time token, lists the agent and revokes it through personalAgentInbound.revoke", async () => {
		mocks.list = [
			{
				id: "11111111-1111-4111-8111-111111111111",
				sourceAgentName: "Cedar",
				active: true,
			},
		];
		mocks.revoke.mockResolvedValue({ revoked: true });
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
		await act(async () => root.render(<PersonalAgentEnrollments />));
		expect(host.textContent).toContain("Cedar");
		mocks.enroll.mockResolvedValue({ enrollment: {}, token: "tok_secret_123" });
		const set = (el: Element, proto: object, value: string) => {
			Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
			el.dispatchEvent(
				new Event(el instanceof HTMLSelectElement ? "change" : "input", {
					bubbles: true,
				}),
			);
		};
		await act(async () => {
			set(
				host.querySelector("#personal-agent-name")!,
				HTMLInputElement.prototype,
				"Cedar",
			);
			set(
				host.querySelector("#personal-agent-project")!,
				HTMLSelectElement.prototype,
				PROJECT,
			);
		});
		await act(async () => {
			host.querySelector("form")!.requestSubmit();
		});
		expect(mocks.enroll).toHaveBeenCalledWith({
			sourceAgentName: "Cedar",
			projectId: PROJECT,
		});
		expect(host.textContent).toContain("tok_secret_123");
		const buttons = () => Array.from(document.querySelectorAll("button"));
		await act(async () => {
			buttons()
				.find((b) => b.textContent === "Revoke")!
				.click();
		});
		await act(async () => {
			buttons()
				.find((b) => b.textContent === "Revoke agent")!
				.click();
		});
		expect(mocks.revoke).toHaveBeenCalledWith({
			id: "11111111-1111-4111-8111-111111111111",
		});
	});
});
