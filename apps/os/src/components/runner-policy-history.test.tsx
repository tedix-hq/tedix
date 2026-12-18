import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { PolicyHistorySection } from "./runner-policy-history";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it.each([
	{ newest: 33, count: 20, oldest: 14 },
	{ newest: 2, count: 2, oldest: 1 },
])(
	"shows accurate changes when history ends at revision #$oldest",
	async ({ newest, count, oldest }) => {
		const revisions = Array.from({ length: count }, (_, index) => ({
			revision: newest - index,
			updatedAt: "2026-12-18T00:00:00.000Z",
			updatedBy: "test-user",
			policy: { ...platformRunnerPolicy, coordinated: index === 0 },
		}));
		const client = new QueryClient();
		const query = new QueryObserver<{ revisions: typeof revisions }>(client, {
			queryKey: ["test-runner-policy-history"],
			initialData: { revisions },
			enabled: false,
		}).getCurrentResult();
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () =>
				root.render(
					<PolicyHistorySection
						query={query}
						workTitles={new Map()}
						editorName={() => undefined}
						currentRevisionNumber={newest}
						canEdit={false}
						busy={false}
						onRevert={() => {}}
					/>,
				),
			);
			const buttons = host.querySelectorAll("button");
			expect(buttons[0]?.textContent).toBe("1 change");
			expect(host.textContent).toContain(
				"Coordinated supervision across connected Macs: off → on",
			);
			expect(host.textContent).toContain(`Revision #${oldest}`);
			if (oldest === 1) {
				expect(buttons).toHaveLength(count);
				expect(host.textContent).toContain(
					"Created initial organization runner policy.",
				);
			} else {
				expect(buttons).toHaveLength(count - 1);
				expect(host.textContent).toContain("Earlier revisions are not loaded.");
				expect(host.textContent).not.toContain(
					"Created initial organization runner policy.",
				);
			}
		} finally {
			await act(async () => root.unmount());
			host.remove();
			client.clear();
		}
	},
);
