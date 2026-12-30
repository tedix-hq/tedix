import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import { PageSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { TableCell, TableHead, TableRow } from "@/components/kumo/table";
import { osQuery } from "@/lib/os-query-options";
import {
	AppTabTable,
	AppTabHeader,
	AppTabError,
} from "./app-detail-tab-shared";
import { inputFieldChanges, toolReviewApprovalHref } from "./app-tool-schema";
import type { PendingReview } from "./app-tools-shared";

function ReviewText({ value }: { value: string | null }) {
	return value ? (
		<Text as="p" role="label" className="m-0 whitespace-pre-wrap break-words">
			{value}
		</Text>
	) : (
		<Text as="p" role="label" tone="secondary" className="m-0">
			None
		</Text>
	);
}

function PendingReviewItem({ review }: { review: PendingReview }) {
	const isNew = review.before === null;
	const descriptionChanged =
		isNew || review.before?.description !== review.after.description;
	const fields = inputFieldChanges(
		review.before?.inputSchema ?? null,
		review.after.inputSchema,
	);
	return (
		<li
			className="grid gap-3 rounded-lg border border-kumo-line p-4"
			data-testid="pending-tool-review"
		>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<Text as="span" role="body" weight="medium" className="break-all">
					{review.toolId}
				</Text>
				<Badge variant={isNew ? "secondary" : "outline"}>
					{isNew ? "New tool" : "Changed"}
				</Badge>
				<Badge variant="outline">
					{review.source === "openapi" ? "OpenAPI" : "Upstream MCP server"}
				</Badge>
			</div>
			{descriptionChanged ? (
				<div className="grid gap-2 sm:grid-cols-2">
					{!isNew && (
						<div className="min-w-0">
							<Text as="p" role="label" tone="secondary" className="m-0">
								Description before
							</Text>
							<ReviewText value={review.before?.description ?? null} />
						</div>
					)}
					<div className="min-w-0">
						<Text as="p" role="label" tone="secondary" className="m-0">
							{isNew ? "Description" : "Description after"}
						</Text>
						<ReviewText value={review.after.description} />
					</div>
				</div>
			) : (
				<Text as="p" role="label" tone="secondary" className="m-0">
					Description unchanged.
				</Text>
			)}
			{fields.length > 0 ? (
				<AppTabTable
					label={`Input fields for ${review.toolId}`}
					headings={
						<>
							<TableHead>Input field</TableHead>
							{!isNew && <TableHead>Before</TableHead>}
							<TableHead>{isNew ? "Definition" : "After"}</TableHead>
						</>
					}
				>
					{fields.map((field) => (
						<TableRow key={field.name}>
							<TableCell className="whitespace-normal break-all">
								<Text as="span" role="label" weight="medium">
									{field.name}
								</Text>
							</TableCell>
							{!isNew && (
								<TableCell className="whitespace-normal">
									<ReviewText value={field.before} />
								</TableCell>
							)}
							<TableCell className="whitespace-normal">
								<ReviewText value={field.after} />
							</TableCell>
						</TableRow>
					))}
				</AppTabTable>
			) : (
				<Text as="p" role="label" tone="secondary" className="m-0">
					{isNew ? "Takes no input fields." : "Input fields unchanged."}
				</Text>
			)}
		</li>
	);
}

/**
 * Upstream tool changes held until an owner approves them. Changed tools keep
 * their approved definition live meanwhile; new tools stay hidden.
 */
export function PendingToolReviews({ appId }: { appId: string }) {
	const reviews = useQuery({
		...osQuery.appTools.listPendingReviews.queryOptions({ input: { appId } }),
		enabled: appId.length > 0,
		staleTime: 30_000,
	});
	if (reviews.isError) {
		return (
			<AppTabError title="Held tool changes are unavailable" query={reviews} />
		);
	}
	const data = reviews.data;
	if (!data) return null;
	const failure = data.scanFailure && (
		<Text as="p" role="body">
			Last app scan failed:{" "}
			{data.scanFailure === "internal"
				? "Tedix couldn’t finish the scan"
				: data.scanFailure}
			.
		</Text>
	);
	if (data.reviews.length === 0) return failure ?? null;
	return (
		<PageSection aria-labelledby="pending-tool-reviews-title">
			{failure}
			<AppTabHeader
				id="pending-tool-reviews-title"
				title="Changes waiting for review"
				description={
					<>
						The upstream server changed or added these tools. Agents keep using
						the approved version of a changed tool, and new tools stay hidden,
						until an owner approves the change.
					</>
				}
				actions={
					<Badge variant="secondary">
						{data.hasMore ? `${data.reviews.length}+` : data.reviews.length}
					</Badge>
				}
			/>
			{data.approvalId ? (
				<Text as="p" role="body" className="m-0">
					<Link href={toolReviewApprovalHref(data.approvalId)}>
						Open the approval to accept or reject these changes
					</Link>
				</Text>
			) : (
				<Text as="p" role="body" tone="secondary" className="m-0">
					No approval request exists for these changes yet. One is created the
					next time this app's tools are checked.
				</Text>
			)}
			<ul className="m-0 grid list-none gap-3 p-0">
				{data.reviews.map((review) => (
					<PendingReviewItem key={review.rowId} review={review} />
				))}
			</ul>
			{data.hasMore && (
				<Text as="p" role="label" tone="secondary" className="m-0">
					Showing the first {data.reviews.length} changes. The approval lists
					all of them.
				</Text>
			)}
		</PageSection>
	);
}
