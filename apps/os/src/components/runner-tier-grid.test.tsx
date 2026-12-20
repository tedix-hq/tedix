import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { resolveProviderSummaries } from "@/lib/runner-policy-providers-read";
import {
	CellEditorDialog,
	type CellEditorTarget,
	TierProviderGridSection,
} from "./runner-tier-grid";

it("opens the selected tier cell and saves through the editor", async () => {
	const policy = {
		...platformRunnerPolicy,
		routing: {
			...platformRunnerPolicy.routing,
			tools: {
				t3: {
					strengths: "Runs coding work.",
					menu: [
						{
							difficulty: "mechanical" as const,
							model: "codex/example-model",
							context: "Team subscription",
						},
					],
				},
			},
		},
	};
	const providers = resolveProviderSummaries(policy, []);
	const onSave = vi.fn();

	function GridWithEditor() {
		const [target, setTarget] = useState<CellEditorTarget | null>(null);
		return (
			<>
				<TierProviderGridSection
					policy={policy}
					providers={providers}
					canEdit
					busy={false}
					onEditCell={(provider, tier) => setTarget({ provider, tier })}
				/>
				<CellEditorDialog
					open={target !== null}
					onOpenChange={(open) => {
						if (!open) setTarget(null);
					}}
					target={target}
					policy={policy}
					busy={false}
					onSave={onSave}
				/>
			</>
		);
	}

	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => root.render(<GridWithEditor />));
		const cell = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Edit Codex Mechanical model"]',
		);
		expect(cell).not.toBeNull();
		await act(async () => cell?.click());

		const save = document.querySelector<HTMLButtonElement>(
			'[role="dialog"] button[type="submit"]',
		);
		expect(save).not.toBeNull();
		await act(async () => save?.click());
		expect(onSave).toHaveBeenCalledExactlyOnceWith(
			"codex",
			"mechanical",
			{
				modelSlug: "example-model",
				effort: null,
				context: "Team subscription",
			},
			"",
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
