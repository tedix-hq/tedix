import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-workspaces";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const blueprintsApi = vi.hoisted(() => ({
	previewApply: vi.fn(),
	apply: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { blueprints: blueprintsApi, workspaces: {} } },
}));

import { BlueprintProvisioningApply } from "./blueprint-provisioning-apply";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const BLUEPRINT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const WORKSPACE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REVISION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PLAN_SHA = "a".repeat(64);

const provisioning = {
	version: 1,
	parameters: { client: { type: "string", required: true } },
} as unknown as NonNullable<OsBlueprintDefinition["provisioning"]>;

function resource(kind: string, key: string, n: number) {
	return {
		kind,
		key,
		id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
	};
}

const receipt = {
	workspaceId: WORKSPACE_ID,
	revisionId: REVISION_ID,
	instanceKey: "acme-2026",
	planSha256: PLAN_SHA,
	replayed: false,
	resources: [
		resource("project", "launch", 1),
		resource("work_item", "kickoff", 2),
		resource("work_item", "handover", 3),
		resource("schedule", "weekly", 4),
	],
};
const preflight = {
	status: "ready",
	instantiateAllowed: true,
	blockingReasons: [],
	configurationReasons: [],
	consentReasons: [],
};

describe("blueprint provisioning apply", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
		vi.clearAllMocks();
	});

	async function settle() {
		await act(async () => {
			for (let tick = 0; tick < 5; tick += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}

	function setValue(field: HTMLInputElement, value: string) {
		const setter = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		act(() => {
			setter?.call(field, value);
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}

	it("shows the previewed plan, writing nothing, before it can be applied", async () => {
		blueprintsApi.previewApply.mockResolvedValue({
			definition: {},
			receipt,
			preflight,
		});
		blueprintsApi.apply.mockResolvedValue({ receipt, preflight });
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		act(() =>
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<BlueprintProvisioningApply
						blueprintId={BLUEPRINT_ID}
						provisioning={provisioning}
					/>
				</QueryClientProvider>,
			),
		);
		cleanups.push(() => {
			act(() => root.unmount());
			container.remove();
		});
		const button = (label: string) => {
			const match = [...container.querySelectorAll("button")].find((node) =>
				node.textContent?.includes(label),
			);
			if (!match) throw new Error(`button not found: ${label}`);
			return match;
		};

		const [instanceKey, workspaceName, client] = [
			...container.querySelectorAll("input"),
		];
		setValue(instanceKey!, "acme-2026");
		setValue(workspaceName!, "Acme launch");
		setValue(client!, "Acme");
		expect(container.textContent).not.toContain("Apply plan");

		act(() => button("Preview plan").click());
		await settle();

		const expected = {
			blueprintId: BLUEPRINT_ID,
			instanceKey: "acme-2026",
			workspaceName: "Acme launch",
			parameters: { client: "Acme" },
		};
		expect(blueprintsApi.previewApply).toHaveBeenCalledWith(expected);
		expect(blueprintsApi.apply).not.toHaveBeenCalled();
		const plan = container.querySelector(
			'[data-testid="blueprint-apply-plan"]',
		);
		expect(plan?.textContent).toContain("nothing has been written yet");
		expect(plan?.textContent).toContain("1 project: launch");
		expect(plan?.textContent).toContain("2 Work items: kickoff, handover");
		expect(plan?.textContent).toContain("1 schedule: weekly");

		act(() => button("Apply plan").click());
		await settle();
		expect(blueprintsApi.apply).toHaveBeenCalledWith({
			...expected,
			expectedPlanSha256: PLAN_SHA,
		});
		expect(container.textContent).toContain(`workspace ${WORKSPACE_ID}`);
	});
});
