import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { WorkspaceChatMessageFiles } from "../src/components/workspace-chat-message-files";
import "../src/styles.css";

const dark = new URLSearchParams(location.search).get("theme") === "dark";
document.documentElement.dataset.mode = dark ? "dark" : "light";
document.documentElement.style.colorScheme = dark ? "dark" : "light";
const client = new QueryClient({
	defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});
const root = createRootRoute({
	component: () => (
		<QueryClientProvider client={client}>
			<WorkspaceChatMessageFiles
				workspaceId="fictional-workspace"
				canSave={false}
				chat={{ conversationId: "c1", seq: 1 }}
				files={[
					{
						outputId: "red",
						title: "Red picture",
						revision: 1,
						revisionId: "r1",
						chatOnly: true,
					},
					{
						outputId: "notes",
						title: "Notes",
						revision: 1,
						revisionId: "r-notes",
						chatOnly: true,
					},
					{
						outputId: "blue",
						title: "Blue picture",
						revision: 1,
						revisionId: "r2",
					},
				]}
			/>
		</QueryClientProvider>
	),
});
const router = createRouter({
	routeTree: root,
	history: createMemoryHistory(),
});
createRoot(document.getElementById("root")!).render(
	<RouterProvider router={router} />,
);
