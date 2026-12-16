import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AppImageUpload } from "./app-image-upload";

const deleteImage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: { images: { delete: deleteImage } },
}));

function button(label: string) {
	const match = Array.from(document.querySelectorAll("button")).find(
		(button) => button.textContent?.trim() === label,
	);
	if (!match) throw new Error(`Missing button: ${label}`);
	return match;
}

it("removes the app logo only after the user confirms", async () => {
	deleteImage.mockResolvedValue({});
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<AppImageUpload appId="app-example" currentImageUrl="/logo.png" />
				</QueryClientProvider>,
			);
		});

		await act(async () => button("Remove").click());
		expect(
			document.querySelector('[role="alertdialog"]')?.textContent,
		).toContain("Remove this logo?");
		expect(deleteImage).not.toHaveBeenCalled();

		await act(async () => button("Cancel").click());
		expect(deleteImage).not.toHaveBeenCalled();

		await act(async () => button("Remove").click());
		await act(async () => {
			Array.from(document.querySelectorAll('[role="alertdialog"] button'))
				.find((b) => b.textContent?.trim() === "Remove")
				?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(deleteImage).toHaveBeenCalledExactlyOnceWith({
			entityType: "app",
			entityId: "app-example",
		});
	} finally {
		act(() => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
