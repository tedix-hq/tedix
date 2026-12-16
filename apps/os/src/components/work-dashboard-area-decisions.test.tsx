import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
	inbox: {} as Record<string, unknown>,
	projects: {} as Record<string, unknown>,
	rows: [] as { project: string }[],
}));

vi.mock("@tanstack/react-query", () => ({ useQuery: () => state.projects }));
vi.mock("@/lib/query-options/projects", () => ({
	projectListQueryOptions: () => ({}),
}));
vi.mock("@/lib/shared-deck-inbox", () => ({ useDeckInbox: () => state.inbox }));
vi.mock("@/lib/use-card-schedule", () => ({
	useCardSchedule: () => ({ now: new Date(0), timeZone: "UTC" }),
}));
vi.mock("./decision-deck-projection", () => ({
	projectDecisionDeck: () => ({ rows: state.rows }),
}));

import { AreaDecisions } from "./work-dashboard-area-decisions";

const render = () =>
	renderToStaticMarkup(
		<AreaDecisions refreshMs={0} selected={undefined} onSelect={() => {}} />,
	);

beforeEach(() => {
	state.rows = [];
	state.projects = { isPending: false, data: { data: [] } };
	state.inbox = {
		pending: false,
		failed: false,
		refetch: vi.fn(),
		requests: [],
		work: [],
		factoryCards: [],
		factoryWaiting: [],
		approvals: { data: [] },
	};
});

it("never says there are no decisions while loading or after a failure", () => {
	state.inbox = { ...state.inbox, pending: true };
	expect(render()).not.toContain("No open decisions");
	expect(render()).toContain("Reading open decisions");

	state.inbox = { ...state.inbox, pending: false, failed: true };
	const failed = render();
	expect(failed).not.toContain("No open decisions");
	expect(failed).toContain("Retry");
});

it("labels an area with an unknown project plainly, not by its id", () => {
	state.rows = [{ project: "project-id-1" }];
	const html = render();
	expect(html).toContain("Unnamed area");
	expect(html).not.toContain("project-id-1");
});
