import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { sectionChanges } from "@/components/core-memory-diff";
import { CoreMemoryHistory } from "@/components/core-memory-history";
import { CoreMemoryNotes } from "@/components/core-memory-notes";
import { CoreMemorySection } from "@/components/core-memory-section";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { usePersonNames } from "@/components/memory-revision-details";
import { formatCount } from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import {
	tediCoreMemoryQueryOptions,
	tediCoreMemoryVersionsQueryOptions,
} from "@/lib/query-options/memory";
import { useCanManageTedis } from "@/lib/tedi-permissions";

/** How many earlier versions the history shows; the server keeps up to 100. */
const CORE_MEMORY_VERSIONS_SHOWN = 20;

/**
 * A tedi's core memory: the short sections it reads on every turn and
 * its notes. A person who may update tedis can change them and use their
 * history. Everyone else who may read the tedi sees its memory read-only.
 */
export function CoreMemory({ tediId }: { tediId: string }) {
	const canEdit = useCanManageTedis();
	const queryClient = useQueryClient();
	const core = useQuery(tediCoreMemoryQueryOptions(tediId));
	const versions = useQuery({
		...tediCoreMemoryVersionsQueryOptions(tediId, CORE_MEMORY_VERSIONS_SHOWN),
		enabled: canEdit,
	});
	const people = usePersonNames(canEdit);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: osQuery.tediMemory.key() });

	const listed = versions.data?.versions;
	const changes = useMemo(() => sectionChanges(listed ?? []), [listed]);

	return (
		<>
			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Core memory</SectionTitle>
						<SectionDescription>
							What this tedi keeps in mind on every task: how the team works,
							the project, lessons and open threads. Everyone who can open this
							tedi can read it.
						</SectionDescription>
					</SectionHeading>
					{core.data ? (
						<Badge variant="secondary">
							{formatCount(core.data.usedChars)} of{" "}
							{formatCount(core.data.limitChars)} characters
						</Badge>
					) : null}
				</SectionHeader>
				{core.isPending && <ListSkeleton rows={2} />}
				{core.isError && (
					<LoadError
						title={
							isAuthorizationError(core.error)
								? "Core memory is not readable with your access"
								: "Core memory is unavailable"
						}
						error={core.error}
						onRetry={() => {
							void core.refetch();
						}}
						retrying={core.isFetching}
					/>
				)}
				{core.data && !canEdit && (
					<Text as="p" role="label" tone="secondary" className="m-0">
						You can read this memory. Ask an organization owner or admin if you
						need a change.
					</Text>
				)}
				{core.data && (
					<ul className="m-0 grid list-none gap-1 p-0">
						{core.data.sections.map((section) => (
							<CoreMemorySection
								key={section.key}
								tediId={tediId}
								memory={core.data}
								section={section}
								changedBy={changes[section.key]}
								people={people}
								canEdit={canEdit}
								onSaved={refresh}
							/>
						))}
					</ul>
				)}
				{core.data && (
					<CoreMemoryNotes
						tediId={tediId}
						notes={core.data.notes}
						canEdit={canEdit}
						onChanged={refresh}
					/>
				)}
			</PageSection>

			{canEdit && (
				<CoreMemoryHistory
					tediId={tediId}
					versions={versions}
					people={people}
					onChanged={refresh}
				/>
			)}
		</>
	);
}
