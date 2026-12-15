import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkModelPinsSection } from "./runner-model-pins";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORK_ID = "3f2b8c1e-5a47-4d0b-9c6e-1a2b3c4d5e6f";

async function type(input: HTMLInputElement, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

it("keeps typed values when a save fails and explains a malformed Work Item ID", async () => {
	const onAddPin = vi.fn();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<WorkModelPinsSection
					policy={{ routing: {} } as OrganizationRunnerPolicy}
					workTitles={new Map()}
					canEdit
					busy={false}
					onAddPin={onAddPin}
					onRemovePin={vi.fn()}
				/>,
			),
		);
		const idInput = host.querySelector<HTMLInputElement>(
			'input[aria-label="Work Item ID"]',
		);
		const modelInput = host.querySelector<HTMLInputElement>(
			'input[aria-label="Model"]',
		);
		const pin = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Pin model",
		);
		if (!idInput || !modelInput || !pin) throw new Error("form not rendered");

		await type(modelInput, "codex/gpt-6.2-sol");
		await type(idInput, "not-a-work-item");
		expect(host.textContent).toContain("Enter the full Work Item ID");
		expect(pin.disabled).toBe(true);

		await type(idInput, WORK_ID);
		expect(host.textContent).not.toContain("Enter the full Work Item ID");
		expect(pin.disabled).toBe(false);

		await act(async () => pin.click());
		expect(onAddPin).toHaveBeenCalledWith(
			{ workItemId: WORK_ID, executor: "t3", model: "codex/gpt-6.2-sol" },
			expect.any(Function),
		);
		// The save failed, so onSaved was never called: nothing is cleared.
		expect(idInput.value).toBe(WORK_ID);
		expect(modelInput.value).toBe("codex/gpt-6.2-sol");

		await act(async () => onAddPin.mock.calls[0]?.[1]());
		expect(idInput.value).toBe("");
		expect(modelInput.value).toBe("");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
