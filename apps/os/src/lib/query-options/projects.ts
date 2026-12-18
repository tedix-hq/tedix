import { osQuery } from "@/lib/os-query-options";

export const projectListQueryOptions = (
	limit: number,
	options: { offset?: number; search?: string } = {},
) => osQuery.projects.list.queryOptions({ input: { limit, ...options } });

export const projectListPagesQueryOptions = (limit: number) =>
	osQuery.projects.list.infiniteOptions({
		input: (offset: number) => ({ limit, offset }),
		initialPageParam: 0,
		getNextPageParam: ({ pagination }) =>
			pagination.hasMore ? pagination.offset + pagination.limit : undefined,
	});

export const projectRollupQueryOptions = (id: string) =>
	osQuery.projects.getRollup.queryOptions({ input: { id } });

/** The whole Portfolio home in one read; a tab switch never refetches it. */
export const projectPortfolioQueryOptions = () =>
	osQuery.projects.getPortfolio.queryOptions({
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

/** A project's recorded health judgments, newest first. */
export const projectHealthJudgmentsQueryOptions = (id: string) =>
	osQuery.projects.listHealthJudgments.queryOptions({
		input: { id, limit: 20 },
	});

/** Every factory's verdict; callers keep the ones in their project. */
export const factoryHealthQueryOptions = () =>
	osQuery.projects.inspectFactoryHealth.queryOptions({
		input: {},
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});

export const projectDetailQueryOptions = (id: string) =>
	osQuery.projects.get.queryOptions({ input: { id } });
