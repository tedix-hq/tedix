import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SupervisionDefaultsSection } from "./runner-supervision-defaults";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it.each([
	[" my-skill ", "my-skill"],
	["", null],
	["   ", null],
])("saves %j as %j and keeps the draft until success", async (draft, rules) => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const onUpdate = vi.fn();
	const render = (policy: OrganizationRunnerPolicy) =>
		root.render(
			<SupervisionDefaultsSection
				policy={policy}
				canEdit
				canEditMachineWrites
				busy={false}
				onUpdate={onUpdate}
				onMachineWritesChange={vi.fn()}
				onLimitsChange={vi.fn()}
			/>,
		);
	const policy: OrganizationRunnerPolicy = {
		runners: [],
		routing: {
			version: 1,
			nearLimitPercent: 90,
			signalMaxAgeMs: 60_000,
			rules: [],
		},
		rules: "old-skill",
	};

	try {
		await act(async () => render(policy));
		const input = host.querySelector<HTMLInputElement>(
			'input[aria-label="Default instructions for agents"]',
		)!;
		const save = input.form!.querySelector<HTMLButtonElement>(
			'button[type="submit"]',
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, draft);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});

		await act(async () => save.click());
		expect(onUpdate).toHaveBeenCalledExactlyOnceWith(
			{ rules },
			expect.any(Function),
		);
		expect(input.value).toBe(draft);
		expect(save.disabled).toBe(false);

		await act(async () => {
			render({ ...policy, rules: rules ?? undefined });
			onUpdate.mock.calls[0]![1]();
		});
		expect(input.value).toBe(rules ?? "");
		expect(save.disabled).toBe(true);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
