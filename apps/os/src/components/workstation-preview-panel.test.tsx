import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { WorkstationPreviewPanel } from "./workstation-preview-panel";

const { revokeAttemptWorkstationPreview } = vi.hoisted(() => ({
	revokeAttemptWorkstationPreview: vi.fn(),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("@/lib/api", () => ({
	osApi: { workItems: { revokeAttemptWorkstationPreview } },
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: {
			authority: { role: "owner", permissions: ["secrets:manage"] },
		},
	}),
}));
vi.mock("@/lib/query-options/work", () => ({
	workstationPreviewQueryOptions: () => ({
		queryKey: ["preview"],
		queryFn: async () => ({
			preview: { id: "preview-1", port: 5173 },
			status: 200,
			contentType: "text/plain",
			bodyBase64: "aGk=",
			truncated: false,
			fetchedAt: "2026-12-16T10:00:00.000Z",
		}),
	}),
}));

async function until(check: () => boolean) {
	for (let i = 0; i < 50 && !check(); i++) {
		await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
	}
}

function button(label: string, within: ParentNode = document) {
	const match = [...within.querySelectorAll("button")].find(
		(candidate) => candidate.textContent === label,
	);
	if (!match) throw new Error(`No ${label} button`);
	return match;
}

describe("revoking a workstation preview", () => {
	it("asks first, keeps the preview on Cancel and revokes only after confirming", async () => {
		revokeAttemptWorkstationPreview.mockResolvedValue({});
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={new QueryClient()}>
						<WorkstationPreviewPanel workItemId="work-1" attemptId="att-1" />
					</QueryClientProvider>,
				);
			});
			await until(() => !!container.textContent?.includes("Open preview"));
			await act(async () => button("Open preview", container).click());
			await act(async () => button("Revoke", container).click());
			await until(() => !!document.querySelector('[role="alertdialog"]'));
			const dialog = document.querySelector('[role="alertdialog"]')!;
			expect(dialog.textContent).toContain("port 5173");
			expect(revokeAttemptWorkstationPreview).not.toHaveBeenCalled();

			await act(async () => button("Cancel", dialog).click());
			await until(() => !document.querySelector('[role="alertdialog"]'));
			expect(revokeAttemptWorkstationPreview).not.toHaveBeenCalled();
			expect(container.textContent).toContain("Hide preview");

			await act(async () => button("Revoke", container).click());
			await until(() => !!document.querySelector('[role="alertdialog"]'));
			await act(async () =>
				button(
					"Revoke",
					document.querySelector('[role="alertdialog"]')!,
				).click(),
			);
			await until(() => revokeAttemptWorkstationPreview.mock.calls.length > 0);
			expect(revokeAttemptWorkstationPreview).toHaveBeenCalledWith({
				id: "work-1",
				attemptId: "att-1",
				previewId: "preview-1",
			});
			await until(() => !container.textContent?.includes("Hide preview"));
			expect(container.textContent).not.toContain("Hide preview");
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	});
});
