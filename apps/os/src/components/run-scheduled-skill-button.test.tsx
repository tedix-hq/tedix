import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { RunScheduledSkillButton } from "./run-scheduled-skill-button";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { runWorkflow, listWorkflowSchedules } = vi.hoisted(() => ({
	runWorkflow: vi.fn(),
	listWorkflowSchedules: vi.fn(async () => ({
		schedules: [
			{ skillId: "skill", tediId: "tedi", params: { source: "schedule" } },
		],
	})),
}));
vi.mock("@/lib/api", async (load) => {
	const original = await load<typeof import("@/lib/api")>();
	const osApi = new Proxy(original.osApi, {
		get: (client, key) =>
			key === "skills"
				? new Proxy(client.skills, {
						get: (skills, method) =>
							method === "runWorkflow"
								? runWorkflow
								: method === "listWorkflowSchedules"
									? listWorkflowSchedules
									: Reflect.get(skills, method),
					})
				: Reflect.get(client, key),
	});
	return { ...original, osApi };
});

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	runWorkflow.mockReset();
});

async function renderRunButton() {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root?.render(
			<QueryClientProvider client={client}>
				<RunScheduledSkillButton skillId="skill" disabled={false} />
			</QueryClientProvider>,
		),
	);
	return client;
}

async function click(label: string) {
	const button = Array.from(document.querySelectorAll("button")).find(
		(candidate) => candidate.textContent?.trim() === label,
	);
	if (!button) throw new Error(`Button not found: ${label}`);
	await act(async () => button.click());
}

it("starts an ordinary skill without destructive confirmation", async () => {
	runWorkflow.mockResolvedValue({ deduplicated: false });
	const client = await renderRunButton();
	const invalidate = vi.spyOn(client, "invalidateQueries");
	await click("Run now");

	await act(async () =>
		vi.waitFor(() =>
			expect(document.body.textContent).toContain("Run started."),
		),
	);
	expect(runWorkflow).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			confirmDestructive: false,
			params: { source: "schedule" },
			tediId: "tedi",
		}),
	);
	expect(document.querySelector('[role="alertdialog"]')).toBeNull();
	expect(invalidate).toHaveBeenCalledWith({
		queryKey: osQuery.osWorkspaces.schedules.listAll.key(),
	});
});

it("sends destructive confirmation only after acceptance, never after cancelling", async () => {
	runWorkflow.mockImplementation(async ({ confirmDestructive }) => {
		if (confirmDestructive) return { deduplicated: false };
		throw { code: "PRECONDITION_FAILED", data: { skillRevision: 7 } };
	});
	await renderRunButton();
	await click("Run now");
	await act(async () =>
		vi.waitFor(() =>
			expect(document.querySelector('[role="alertdialog"]')).not.toBeNull(),
		),
	);
	expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
	expect(runWorkflow).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			confirmDestructive: false,
			params: { source: "schedule" },
			tediId: "tedi",
		}),
	);
	await click("Cancel");
	expect(runWorkflow).toHaveBeenCalledTimes(1);

	await click("Run now");
	expect(runWorkflow).toHaveBeenCalledTimes(2);
	await click("Run skill");
	expect(runWorkflow).toHaveBeenCalledTimes(3);
	expect(runWorkflow).toHaveBeenLastCalledWith({
		...runWorkflow.mock.calls[1]?.[0],
		confirmDestructive: true,
		expectedSkillRevision: 7,
	});
});
