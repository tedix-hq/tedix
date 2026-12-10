import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
	archive: vi.fn(),
	restore: vi.fn(),
	toastError: vi.fn(),
	toastSuccess: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: { projects: { archive: api.archive, restore: api.restore } },
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: api.toastSuccess, error: api.toastError },
}));

import { ArchiveProjectDialog, ProjectRowMenu } from "./project-row-menu";

const ID = "33333333-3333-4333-8333-000000000001";
const views: Array<() => Promise<void>> = [];

async function mount(ui: React.ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>{ui}</QueryClientProvider>,
		);
	});
	views.push(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	});
	return host;
}

function button(label: string) {
	const found = [...document.body.querySelectorAll("button, [role=menuitem]")]
		.filter((candidate) => candidate.textContent?.trim() === label)
		.at(-1);
	if (!found) throw new Error(`${label} was not rendered`);
	return found;
}

async function click(element: Element) {
	await act(async () => {
		element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
}

async function settles(assertion: () => void) {
	await vi.waitFor(async () => {
		await act(async () => {
			await Promise.resolve();
		});
		assertion();
	});
}

beforeEach(() => vi.resetAllMocks());
afterEach(async () => {
	while (views.length > 0) await views.pop()?.();
});

describe("ArchiveProjectDialog", () => {
	it("lists the dependents and archives only after they are confirmed", async () => {
		const dependents = [
			{ key: "work:1", label: "3 open Work Items" },
			{ key: "factory:1", label: "a factory schedule" },
		];
		api.archive
			.mockRejectedValueOnce(
				Object.assign(new Error("This project is still in use"), {
					data: { code: "ROW_IN_USE", dependents },
				}),
			)
			.mockResolvedValueOnce({ id: ID, status: "archived" });
		const onOpenChange = vi.fn();
		await mount(
			<ArchiveProjectDialog
				project={{ id: ID }}
				title="Harbor"
				open
				onOpenChange={onOpenChange}
			/>,
		);

		await click(button("Archive"));
		await settles(() => expect(api.archive).toHaveBeenCalledTimes(1));
		expect(api.archive.mock.calls[0]![0]).toEqual({ id: ID });
		await settles(() =>
			expect(document.body.textContent).toContain(
				"3 open Work Items; a factory schedule",
			),
		);
		expect(onOpenChange).not.toHaveBeenCalledWith(false);

		await click(button("Archive anyway"));
		await settles(() => expect(api.archive).toHaveBeenCalledTimes(2));
		expect(api.archive.mock.calls[1]![0]).toEqual({
			id: ID,
			acknowledgeDependents: ["work:1", "factory:1"],
		});
		await settles(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(api.toastSuccess).toHaveBeenCalledWith("Archived Harbor");
	});
});

describe("ProjectRowMenu", () => {
	it("restores an archived project to its saved status", async () => {
		api.restore.mockResolvedValue({ id: ID, status: "paused" });
		await mount(
			<ProjectRowMenu
				project={{ id: ID, status: "archived" }}
				title="Harbor"
				canRestore
			/>,
		);
		await click(document.querySelector('[aria-label="Actions for Harbor"]')!);
		await click(button("Restore"));
		await settles(() => expect(api.restore).toHaveBeenCalledTimes(1));
		expect(api.restore.mock.calls[0]![0]).toEqual({ id: ID });
		await settles(() =>
			expect(api.toastSuccess).toHaveBeenCalledWith(
				"Restored Harbor as Paused",
			),
		);
	});

	it("offers no restore to a member who cannot restore", async () => {
		const host = await mount(
			<ProjectRowMenu
				project={{ id: ID, status: "archived" }}
				title="Harbor"
				canRestore={false}
			/>,
		);
		expect(host.querySelector("button")).toBeNull();
	});
});
