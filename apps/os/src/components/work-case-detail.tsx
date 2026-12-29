import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { Textarea } from "@/components/kumo/textarea";
import {
	WorkCaseMoveDialog,
	WorkCaseStage,
	useWorkCaseActions,
} from "@/components/work-case-actions";
import { EpicDelivery } from "@/components/work-case-badges";
import { useProjectNames } from "@/components/work-case-forms";
import { WorkCaseFailure, WorkCaseLayout } from "@/components/work-case-layout";
import { EpicProgress, EpicTimeline } from "@/components/work-case-progress";
import { WorkCasePending } from "@/components/work-route-pending";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { osApi } from "@/lib/api";
import { useOsFormattingPreferences } from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import { workCaseDetailQueryOptions } from "@/lib/query-options/work";
import { absoluteDate, absoluteTime } from "@/lib/time";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useKeptText } from "@/lib/use-kept-text";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import type { WorkCaseTab } from "@/lib/work-route-search";
import { WorkCaseItems, useWorkCaseItems } from "./work-case-items";
import {
	MutationError,
	OperationActor,
	useCursorPaging,
} from "./work-operations-shared";

export function WorkCasePage({
	caseId,
	tab = "overview",
	onTabChange,
}: {
	caseId: string;
	tab?: WorkCaseTab;
	onTabChange?: (tab: WorkCaseTab) => void;
}) {
	useOsFormattingPreferences();
	const client = useQueryClient();
	const itemPaging = useCursorPaging<string>();
	const detailOptions = workCaseDetailQueryOptions(caseId, itemPaging.cursor);
	const query = useQuery({
		...detailOptions,
		meta: LIVE_QUERY_META,
	});
	const projects = useProjectNames();
	const refresh = () =>
		Promise.all([
			client.invalidateQueries({
				queryKey: detailOptions.queryKey,
			}),
			client.invalidateQueries({
				queryKey: workCaseDetailQueryOptions(caseId).queryKey,
			}),
			client.invalidateQueries({ queryKey: osQueryKeys.workCases() }),
		]);
	const actions = useWorkCaseActions(
		caseId,
		query.data?.workCase.version,
		refresh,
	);
	const items = useWorkCaseItems({
		caseId,
		detail: query.data,
		paging: itemPaging,
		refresh,
	});
	const authority = useOsOperationalContext().data?.authority;
	const canManage = authority?.role === "owner" || authority?.role === "admin";
	const [comment, setComment] = useKeptText(
		`tedix.work-comment.draft.${caseId}`,
	);
	const addComment = useMutation({
		mutationFn: (body: string) =>
			osApi.workItems.addCaseComment({ caseId, body }),
		onSuccess: async () => {
			setComment("");
			await refresh();
		},
	});
	useDocumentTitle(
		query.data ? `${query.data.workCase.title} · Work` : "Work group",
	);
	if (query.isPending) return <WorkCasePending />;
	if (query.isError || !query.data)
		return (
			<WorkCaseFailure>
				<WorkReadFailure
					title="Work group unavailable"
					error={query.error}
					onRetry={() => query.refetch({ cancelRefetch: false })}
					retrying={query.isFetching}
				/>
			</WorkCaseFailure>
		);
	const { workCase: record, timeline, notes } = query.data;
	const { delivery, setMoveOpen } = actions;
	const projectName = record.projectId ? projects.get(record.projectId) : null;

	return (
		<WorkCaseLayout
			detail={query.data}
			projectName={projectName}
			tab={tab}
			onTabChange={onTabChange}
			onMove={canManage ? () => setMoveOpen(true) : undefined}
		>
			{tab === "overview" && (
				<>
					{timeline && (
						<>
							<EpicProgress
								waves={timeline}
								openedAt={record.openedAt}
								target={record.targetResolutionAt}
							/>
							<EpicTimeline waves={timeline} />
						</>
					)}
					<EpicDelivery
						key={`${record.targetResolutionAt}|${record.proofRef}`}
						record={record}
						isPending={delivery.isPending}
						onSave={(value) => delivery.mutate(value)}
					/>
					<MutationError error={delivery.error} />
					<WorkCaseStage
						stage={record.stage}
						canReopen={canManage}
						actions={actions}
					/>
				</>
			)}
			{tab === "comments" && (
				<PageSection aria-label="Comments" data-epic-comments>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Comments</SectionTitle>
							<SectionDescription>
								Decisions and notes about this work group.
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<form
						className="grid gap-3"
						data-epic-comment-form
						onSubmit={(event) => {
							event.preventDefault();
							const body = comment.trim();
							if (body && !addComment.isPending) addComment.mutate(body);
						}}
					>
						<Textarea
							aria-label="Add a comment"
							placeholder="Share an update or note a decision"
							value={comment}
							maxLength={10_000}
							disabled={addComment.isPending}
							onChange={(event) => setComment(event.target.value)}
						/>
						<div>
							<Button
								type="submit"
								disabled={!comment.trim() || addComment.isPending}
							>
								{addComment.isPending ? "Posting…" : "Post comment"}
							</Button>
						</div>
						<MutationError error={addComment.error} />
					</form>
					{notes.length ? (
						<Collection
							aria-label="Comments"
							className="[&>li]:px-4 [&>li]:py-3"
						>
							{notes.map((note) => (
								<li
									className="grid min-w-0 gap-2"
									key={note.id}
									data-epic-comment
								>
									<div className="flex min-w-0 flex-wrap items-center gap-x-2">
										<OperationActor
											type={note.authorType}
											id={note.authorId ?? "system"}
										/>
										<Text as="span" role="label" tone="secondary">
											<time
												dateTime={note.createdAt}
												title={absoluteTime(note.createdAt)}
											>
												{absoluteDate(note.createdAt)}
											</time>
										</Text>
									</div>
									<Text
										as="p"
										role="body"
										className="whitespace-pre-wrap break-words"
									>
										{note.body}
									</Text>
								</li>
							))}
						</Collection>
					) : (
						<Text tone="secondary">
							No comments yet. Write the first one above.
						</Text>
					)}
				</PageSection>
			)}
			<WorkCaseItems
				items={items}
				visible={tab === "items"}
				canManage={canManage}
			/>
			<WorkCaseMoveDialog
				currentProjectId={record.projectId}
				actions={actions}
			/>
		</WorkCaseLayout>
	);
}
