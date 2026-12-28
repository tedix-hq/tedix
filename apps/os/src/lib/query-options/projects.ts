import { queryOptions } from "@tanstack/react-query";
import { osApi } from "@/lib/api";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";

export const projectListQueryOptions = (
	limit: number,
	options: { offset?: number; search?: string } = {},
) => osQuery.projects.list.queryOptions({ input: { limit, ...options } });

export const projectListPagesQueryOptions = (
	limit: number,
	filter: { status?: "active" } = {},
) =>
	osQuery.projects.list.infiniteOptions({
		input: (offset: number) => ({ limit, offset, ...filter }),
		initialPageParam: 0,
		getNextPageParam: ({ pagination }) =>
			pagination.hasMore ? pagination.offset + pagination.limit : undefined,
	});

export const projectRollupQueryOptions = (id: string) =>
	osQuery.projects.getRollup.queryOptions({
		meta: LIVE_QUERY_META,
		input: { id },
	});

/** The whole Portfolio home in one read; a tab switch never refetches it. */
export const projectPortfolioQueryOptions = () =>
	osQuery.projects.getPortfolio.queryOptions({
		meta: LIVE_QUERY_META,
		input: {},
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});

/** Each factory's last 7 days, read once per Portfolio visit. */
export const factoryScoreboardQueryOptions = () =>
	osQuery.projects.getFactoryScoreboard.queryOptions({
		input: {},
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});

export const PROJECT_HEALTH_PAGE_SIZE = 20;

type ProjectHealthCursor = { observedAt: string; id: string } | undefined;

/** A project's recorded health judgments, newest first. */
export const projectHealthJudgmentsQueryOptions = (id: string) =>
	osQuery.projects.listHealthJudgments.infiniteOptions({
		// Read one extra row to determine whether there's another page.
		input: (before: ProjectHealthCursor) => ({
			id,
			limit: PROJECT_HEALTH_PAGE_SIZE + 1,
			...(before ? { before } : {}),
		}),
		initialPageParam: undefined as ProjectHealthCursor,
		getNextPageParam: (page) => {
			if (page.length <= PROJECT_HEALTH_PAGE_SIZE) return undefined;
			const { observedAt, id } = page[PROJECT_HEALTH_PAGE_SIZE - 1]!;
			return { observedAt, id };
		},
	});

/** Every factory's verdict; callers keep the ones in their project. */
export const factoryHealthQueryOptions = () =>
	osQuery.projects.inspectFactoryHealth.queryOptions({
		input: {},
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});

export const projectDetailQueryOptions = (id: string) =>
	osQuery.projects.get.queryOptions({ meta: LIVE_QUERY_META, input: { id } });

const PROJECT_NAME_BATCH = 100;
let nextNames:
	| { ids: Set<string>; names: Promise<Map<string, string>> }
	| undefined;

/** Names asked for in the same moment share one request. */
function readProjectName(id: string): Promise<string | null> {
	if (!nextNames || nextNames.ids.size >= PROJECT_NAME_BATCH) {
		const ids = new Set<string>();
		const batch = {
			ids,
			names: new Promise((resolve) => setTimeout(resolve)).then(async () => {
				if (nextNames === batch) nextNames = undefined;
				const { data } = await osApi.projects.list({
					ids: [...ids],
					limit: ids.size,
				});
				return new Map(data.map((project) => [project.id, project.name]));
			}),
		};
		nextNames = batch;
	}
	nextNames.ids.add(id);
	return nextNames.names.then((names) => names.get(id) ?? null);
}

/** One project's name, or null when the person cannot read the project. */
export const projectNameQueryOptions = (id: string) =>
	queryOptions({
		queryKey: osQuery.projects.list.key({ input: { ids: [id] } }),
		queryFn: () => readProjectName(id),
		select: (name) => ({ id, name }),
	});
