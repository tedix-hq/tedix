import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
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

const api = vi.hoisted(() => ({
	personal: vi.fn(),
	choosePersonal: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { workspaces: api } },
}));

import { WorkspaceChatsField } from "./workspace-chats-field";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ids = {
	home: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	other: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
	shared: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const ws = (id: string) => ({ id, name: id.slice(0, 4) }) as OsWorkspace;

const cleanups: Array<() => void> = [];

function render(workspace: OsWorkspace): HTMLElement {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceChatsField workspace={workspace} />
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 6; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

const useButton = (c: HTMLElement) =>
	[...c.querySelectorAll("button")].find(
		(b) => b.textContent?.trim() === "Use for new chats",
	);

beforeEach(() => {
	vi.clearAllMocks();
	api.personal.mockResolvedValue({
		workspace: ws(ids.home),
		created: false,
		choices: [ws(ids.home), ws(ids.other)],
	});
});

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("WorkspaceChatsField", () => {
	it("is hidden for a workspace that is not a private choice", async () => {
		const container = render(ws(ids.shared));
		await flush();
		expect(container.textContent).toBe("");
	});

	it("marks the current chat home without a button", async () => {
		const container = render(ws(ids.home));
		await flush();
		expect(container.textContent).toContain("New chats run in this workspace");
		expect(useButton(container)).toBeUndefined();
	});

	it("chooses the workspace on click", async () => {
		api.choosePersonal.mockResolvedValue({ workspace: ws(ids.other) });
		const container = render(ws(ids.other));
		await flush();
		await act(async () => useButton(container)?.click());
		await flush();
		expect(api.choosePersonal).toHaveBeenCalledWith({ workspaceId: ids.other });
	});

	it("shows the message when the API refuses", async () => {
		api.choosePersonal.mockRejectedValue(new Error("Workspace is shared."));
		const container = render(ws(ids.other));
		await flush();
		await act(async () => useButton(container)?.click());
		await flush();
		expect(container.textContent).toContain("Workspace is shared.");
	});
});
