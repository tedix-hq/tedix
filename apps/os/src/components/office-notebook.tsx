import { LoadError } from "@/components/kumo/alert";
import { ListSkeleton } from "@/components/list-skeleton";
import { LedgerRow } from "@/components/work-ledger-row";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import {
	Card,
	CardAction,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { notebookLessonsQueryOptions } from "@/lib/query-options/work-operations";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import {
	isToday,
	lessonSubject,
	learnedFromLine,
	NOTEBOOK_SUBJECTS,
} from "@/components/office-knocks";

export function Notebook({ since }: { since: string }) {
	const lessons = useQuery(notebookLessonsQueryOptions());
	const profile = useQuery({ ...userProfileQueryOptions(), retry: false });
	const firstName = profile.data?.name?.trim().split(/\s+/)[0];
	const title = firstName ? `How ${firstName} works` : "How you work";
	const groups = NOTEBOOK_SUBJECTS.map(
		(subject) =>
			[
				subject,
				(lessons.data?.lessons ?? []).filter(
					(lesson) => lessonSubject(lesson.text) === subject,
				),
			] as const,
	).filter(([, list]) => list.length > 0);
	return (
		<PageSection aria-labelledby="office-notebook-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="office-notebook-title">{title}</SectionTitle>
					<SectionDescription>
						Every session reads this notebook before it starts. Your corrections
						add to it.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{lessons.isPending ? (
				<div role="status" aria-busy="true" aria-label="Loading notebook">
					<ListSkeleton />
				</div>
			) : lessons.isError ? (
				<LoadError
					title="Couldn't load the notebook"
					error={lessons.error}
					onRetry={lessons.refetch}
					retrying={lessons.isFetching}
				/>
			) : groups.length === 0 ? (
				<Empty appearance="quiet">
					<EmptyHeader>
						<EmptyTitle>The notebook is empty</EmptyTitle>
						<EmptyDescription>
							Lines appear after you correct a session.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			) : (
				<div className="grid gap-3">
					{groups.map(([subject, list]) => (
						<Card key={subject} size="sm">
							<CardHeader>
								<CardTitle>{subject}</CardTitle>
								<CardAction>
									<Text as="span" role="label" tone="secondary">
										{list.length}
									</Text>
								</CardAction>
							</CardHeader>
							<CardContent>
								<Collection appearance="inline">
									{list.map((lesson) => {
										const source = learnedFromLine(lesson.learnedFrom);
										const fresh = isToday(lesson.addedAt, since);
										return (
											<LedgerRow
												key={lesson.id}
												title={
													<span title={lesson.id} className="line-clamp-4">
														{lesson.text}
													</span>
												}
												meta={
													source || fresh ? (
														<span className="flex flex-wrap items-center gap-2">
															{source}
															{fresh ? (
																<Badge variant="success">New today</Badge>
															) : null}
														</span>
													) : null
												}
											/>
										);
									})}
								</Collection>
							</CardContent>
						</Card>
					))}
				</div>
			)}
		</PageSection>
	);
}
