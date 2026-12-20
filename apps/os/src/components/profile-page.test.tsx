import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ProfilePage } from "./profile-page";

const userProfile = vi.hoisted(() => ({
	requestAvatarUpload: vi.fn(),
	confirmAvatarUpload: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ osApi: { userProfile } }));
vi.mock("@/lib/query-options/admin", () => ({
	userProfileQueryOptions: () => ({
		queryKey: ["test-profile"],
		queryFn: async () => ({
			name: "Ada Lovelace",
			email: "ada@example.test",
			avatarUrl: null,
			revision: 1,
		}),
	}),
}));
vi.mock("@/lib/use-os-identity", () => ({
	useOsIdentity: () => ({ name: "", email: "" }),
}));
vi.mock("@/shared/os-tenant", () => ({
	resolveOsTenant: () => ({ kind: "tenant", slug: "example" }),
}));
vi.mock("@/account/account-frame", () => ({
	AccountFrame: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/outbound-style-profile", () => ({
	OutboundStyleProfile: () => null,
}));
vi.mock("@/components/kumo/toast", () => ({ toast: { success: vi.fn() } }));

it("uploads a photo selected on the profile page before confirming it", async () => {
	const uploadURL = "https://images.example.test/upload";
	userProfile.requestAvatarUpload.mockResolvedValue({
		imageId: "avatar",
		uploadURL,
		uploadNonce: "nonce",
	});
	userProfile.confirmAvatarUpload.mockResolvedValue({
		url: "https://images.example.test/avatar",
		revision: 2,
	});
	const upload = vi.fn(async () => new Response(null, { status: 200 }));
	vi.stubGlobal("fetch", upload);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient();

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ProfilePage />
				</QueryClientProvider>,
			);
		});
		const input = await vi.waitFor(async () => {
			await act(async () => {});
			const field = container.querySelector<HTMLInputElement>(
				'input[aria-label="Choose profile photo"]',
			);
			if (!field) throw new Error("Profile photo input did not render");
			return field;
		});
		const file = new File(["avatar"], "photo.png", { type: "image/png" });

		await act(async () => {
			Object.defineProperty(input, "files", { value: [file] });
			input.dispatchEvent(new Event("change", { bubbles: true }));
		});

		expect(userProfile.requestAvatarUpload).toHaveBeenCalledWith({});
		expect(upload).toHaveBeenCalledWith(uploadURL, {
			method: "POST",
			body: expect.any(FormData),
		});
		expect(userProfile.confirmAvatarUpload).toHaveBeenCalledWith({
			imageId: "avatar",
			uploadNonce: "nonce",
		});
		expect(userProfile.confirmAvatarUpload).toHaveBeenCalledAfter(upload);
	} finally {
		act(() => root.unmount());
		client.clear();
		container.remove();
		vi.unstubAllGlobals();
	}
});
