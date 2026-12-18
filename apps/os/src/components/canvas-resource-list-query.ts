/** The slice of a TanStack list query the rail renders; structural on purpose. */
export type ResourceListQuery<TItem> = {
	refetch: () => Promise<unknown>;
	isFetching: boolean;
	isPending: boolean;
	isError: boolean;
	error: unknown;
	data: { items: TItem[] } | undefined;
};
