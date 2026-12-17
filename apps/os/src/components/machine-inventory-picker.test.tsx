import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	machineInventoryChoices,
	MachineInventoryPicker,
} from "@/components/machine-inventory-picker";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("blocks refresh while loading and enables it when loading ends", () => {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const onRefresh = vi.fn();
	const render = (loading: boolean) =>
		act(() =>
			root.render(
				<MachineInventoryPicker
					items={[]}
					loading={loading}
					error={false}
					value=""
					onChange={vi.fn()}
					onRefresh={onRefresh}
				/>,
			),
		);
	const refreshButton = () =>
		[...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Refresh machine sessions",
		);

	try {
		render(true);
		expect(container.textContent).not.toContain("Loading active machines");
		expect(container.textContent).not.toContain("No active machine sessions");
		expect(refreshButton()?.disabled).toBe(true);
		act(() => refreshButton()?.click());
		expect(onRefresh).not.toHaveBeenCalled();

		render(false);
		expect(container.textContent).toContain("No active machine sessions");
		expect(refreshButton()?.disabled).toBe(false);
		act(() => refreshButton()?.click());
		expect(onRefresh).toHaveBeenCalledOnce();
	} finally {
		act(() => root.unmount());
		container.remove();
	}
});

const item = (principalId: string, principalName: string, n: number) =>
	({
		principalId,
		principalName,
		sessionId: `sess-secret-${n}`,
		clientRecordId: `client-secret-${n}`,
		mcpServerId: "srv",
	}) as never;

describe("machineInventoryChoices", () => {
	it("hides ids from labels and keeps repeated principals distinct", () => {
		const choices = machineInventoryChoices([
			item("p1", "Aaron's MacBook", 1),
			item("p1", "Aaron's MacBook", 2),
			item("p2", "Build box", 3),
		]);
		const labels = choices.map((c) => c.label);
		expect(labels).toEqual([
			"Aaron's MacBook #1",
			"Aaron's MacBook #2",
			"Build box",
		]);
		for (const c of choices) expect(c.label).not.toMatch(/secret/);
		expect(new Set(choices.map((c) => c.value)).size).toBe(3);
		expect(choices[0]?.value).toContain("sess-secret-1");
	});
});
