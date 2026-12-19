import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { addWorkModelPin, removeWorkModelPin } from "@/lib/runner-policy-tiers";
import { WorkModelPinsSection } from "./runner-model-pins";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORK_ID = "3f2b8c1e-5a47-4d0b-9c6e-1a2b3c4d5e6f";

it("replaces and removes a model pin by padded Work Item ID for the selected executor", () => {
	const otherExecutorPin = {
		workItemId: WORK_ID,
		executor: "t3",
		model: "codex/gpt-6.2-sol",
	} as const;
	const policy: OrganizationRunnerPolicy = {
		runners: [],
		routing: {
			version: 1,
			nearLimitPercent: 90,
			signalMaxAgeMs: 60_000,
			rules: [{ name: "default", tags: [], sizes: [], risks: [], routes: [] }],
			workModels: [
				{ workItemId: WORK_ID, executor: "codex", model: "old-model" },
				otherExecutorPin,
			],
		},
	};
	const paddedId = ` ${WORK_ID} `;

	const updated = addWorkModelPin(policy, {
		workItemId: paddedId,
		executor: "codex",
		model: " new-model ",
	});
	expect(updated.routing.workModels).toEqual([
		otherExecutorPin,
		{ workItemId: WORK_ID, executor: "codex", model: "new-model" },
	]);
	expect(
		removeWorkModelPin(updated, paddedId, "codex").routing.workModels,
	).toEqual([otherExecutorPin]);
});

async function type(input: HTMLInputElement, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function getByRole(
	host: HTMLElement,
	role: "button",
	{ name }: { name: RegExp },
) {
	const matches = [...host.querySelectorAll<HTMLElement>(role)].filter(
		(element) =>
			name.test(
				element.getAttribute("aria-label") ?? element.textContent ?? "",
			),
	);
	if (matches.length !== 1) {
		throw new Error(
			`Expected one ${role} named ${name}, got ${matches.length}`,
		);
	}
	return matches[0] as HTMLElement;
}

it("names the Work Item and tool on each Unpin button", async () => {
	const onRemovePin = vi.fn();
	const otherId = "9a1c2d3e-4b5f-4a6b-8c7d-0e1f2a3b4c5d";
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<WorkModelPinsSection
					policy={
						{
							routing: {
								workModels: [
									{ workItemId: WORK_ID, executor: "codex", model: "gpt-a" },
									{ workItemId: otherId, executor: "t3", model: "gpt-b" },
								],
							},
						} as OrganizationRunnerPolicy
					}
					workTitles={new Map([[WORK_ID, "Fix login"]])}
					canEdit
					busy={false}
					onAddPin={vi.fn()}
					onRemovePin={onRemovePin}
				/>,
			),
		);
		const titled = getByRole(host, "button", { name: /Unpin Fix login/ });
		const untitled = getByRole(host, "button", {
			name: new RegExp(`Unpin ${otherId}`),
		});
		expect(titled.getAttribute("aria-label")).toBe("Unpin Fix login (Codex)");
		expect(untitled.getAttribute("aria-label")).toBe(`Unpin ${otherId} (T3)`);
		expect(titled.getAttribute("aria-label")).not.toBe(
			untitled.getAttribute("aria-label"),
		);

		await act(async () => untitled.click());
		expect(onRemovePin).toHaveBeenCalledWith(otherId, "t3");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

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
