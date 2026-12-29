import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { KumoLinkProvider } from "@/components/kumo/link-provider";

const file = vi.hoisted(() => ({
	filename: "Fictional demo",
	mimeType: "text/html",
	size: 123,
	url: "/api/workspace-files/fictional/media?sig=1",
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		osWorkspaces: { resources: { getFile: { queryOptions: () => ({}) } } },
	},
}));
vi.mock("@tanstack/react-query", () => ({
	useQuery: () => ({
		isPending: false,
		isError: false,
		isFetching: false,
		data: file,
		refetch: vi.fn(),
	}),
}));
import { WorkspaceFilePreview } from "./workspace-file-preview";

it("offers an uploaded HTML file as a download instead of rendering it", () => {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<KumoLinkProvider>
			<WorkspaceFilePreview
				workspaceId="fictional-workspace"
				resourceId="fictional-resource"
			/>
		</KumoLinkProvider>,
	);
	expect(container.querySelector("iframe")).toBeNull();
	expect(
		container
			.querySelector('a[download="Fictional demo"]')
			?.getAttribute("href"),
	).toBe("/api/workspace-files/fictional/media?sig=1&download=1");
});
