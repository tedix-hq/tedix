import { useInfiniteQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osQuery } from "@/lib/os-query-options";

export default function TeamRulesApp() {
	const rules = useInfiniteQuery({
		...osQuery.rules.list.infiniteOptions({
			input: (offset: number) => ({
				scope: "organization",
				state: "active",
				offset,
				limit: 50,
			}),
			initialPageParam: 0,
			getNextPageParam: (page) => page.nextOffset ?? undefined,
		}),
		staleTime: 0,
	});
	const active = rules.data?.pages.flatMap((page) =>
		page.rules.filter((rule) => !rule.held),
	);
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Team rules</SectionTitle>
					<SectionDescription>
						These rules apply to this tedi when its work matches the rule.{" "}
						<a className="underline" href="/brain?tab=rules">
							View rules in Brain
						</a>
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{rules.isPending && <ListSkeleton rows={2} />}
			{rules.isError ? (
				<LoadError
					title="Couldn’t load team rules"
					error={rules.error}
					onRetry={() =>
						void (rules.isFetchNextPageError
							? rules.fetchNextPage()
							: rules.refetch())
					}
					retrying={rules.isFetching}
				/>
			) : active?.length ? (
				<Collection aria-label="Active team rules">
					{active.map((rule) => (
						<li
							key={rule.id}
							className="whitespace-pre-wrap break-words px-4 py-3"
						>
							{rule.text}
						</li>
					))}
				</Collection>
			) : rules.isSuccess && !rules.hasNextPage ? (
				<Text tone="secondary">There are no active team rules.</Text>
			) : null}
			{rules.hasNextPage && !rules.isError && (
				<Button
					variant="outline"
					disabled={rules.isFetching}
					onClick={() => void rules.fetchNextPage()}
				>
					{rules.isFetchingNextPage ? "Loading rules…" : "Load more team rules"}
				</Button>
			)}
		</PageSection>
	);
}
