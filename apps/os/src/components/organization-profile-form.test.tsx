import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationLogoUpload } from "./organization-profile-form";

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

it("only removes the logo after confirmation and lets the user retry a failed removal", async () => {
	const firstRequest = Promise.withResolvers<void>();
	deleteImage
		.mockReturnValueOnce(firstRequest.promise)
		.mockResolvedValueOnce({});
	const onChanged = vi.fn();
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OrganizationLogoUpload
						organizationId="org-example"
						currentImageUrl="/logo.png"
						onChanged={onChanged}
					/>
				</QueryClientProvider>,
			);
		});

		await act(async () => button("Remove").click());
		expect(
			document.querySelector('[role="alertdialog"]')?.textContent,
		).toContain("Remove organization logo?");
		expect(deleteImage).not.toHaveBeenCalled();
		await act(async () => button("Cancel").click());
		expect(deleteImage).not.toHaveBeenCalled();

		await act(async () => button("Remove").click());
		await act(async () => {
			button("Remove logo").click();
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(deleteImage).toHaveBeenCalledExactlyOnceWith({
			entityType: "organization",
			entityId: "org-example",
		});
		const pendingButton = document.querySelector<HTMLButtonElement>(
			'[role="alertdialog"] button[aria-busy="true"]',
		);
		expect(pendingButton?.textContent).toContain("Removing…");
		expect(pendingButton?.disabled).toBe(true);
		expect(button("Cancel").disabled).toBe(true);

		await act(async () => {
			firstRequest.reject(new Error("Could not remove the logo"));
			await firstRequest.promise.catch(() => {});
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(
			document.querySelector('[role="alertdialog"]')?.textContent,
		).toContain("Could not remove the logo");
		expect(onChanged).not.toHaveBeenCalled();

		await act(async () => button("Try again").click());
		expect(deleteImage).toHaveBeenCalledTimes(2);
		expect(onChanged).toHaveBeenCalledTimes(1);
		expect(
			document.querySelector('[role="alertdialog"][data-open]'),
		).toBeNull();
	} finally {
		act(() => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
