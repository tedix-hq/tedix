import {
	QueryClient,
	QueryClientProvider,
	useQueries,
} from "@tanstack/react-query";
import { ActivityFeedConfigSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { ActivityRunningNow } from "./activity-running-now";

vi.mock("@tanstack/react-query", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-query")>()),
	useQueries: vi.fn(),
}));

it("replaces skeleton rows with the retryable failure when one scope fails before rows arrive", () => {
	const config = ActivityFeedConfigSchema.parse({
		version: 1,
		scope: "organization",
		projects: [],
	});
	const client = new QueryClient();
	const host = document.createElement("div");
	const renderCard = () => {
		host.innerHTML = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<ActivityRunningNow
					config={config}
					followedProjects={["project-a", "project-b"]}
				/>
			</QueryClientProvider>,
		);
	};
	const pending = { isPending: true, isError: false };
	const skeletons = () => host.querySelectorAll('[data-slot="skeleton"]');

	vi.mocked(useQueries).mockReturnValue([pending, pending]);
	renderCard();
	expect(skeletons().length).toBeGreaterThan(1);
	expect(host.textContent).not.toContain("Checking running work");

	vi.mocked(useQueries).mockReturnValue([
		{ isError: true, error: new Error("Read failed") },
		pending,
	]);
	renderCard();
	expect(skeletons()).toHaveLength(0);
	expect(host.textContent).toContain("Could not load running work");
	expect(
		[...host.querySelectorAll("button")].map((button) => button.textContent),
	).toContain("Retry");
	expect(host.textContent).not.toContain("Current activity is unknown.");
	expect(host.textContent).not.toContain("No work is running here.");
});
