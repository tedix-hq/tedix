import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { CreateReviewBatch } from "@/components/create-review-batch";
import { ReviewFeedbackSummary } from "@/components/review-feedback-summary";
import { Text } from "@/components/kumo/text";
import { shareStatus } from "@/components/share-status";
import { osSharesQueryOptions } from "@/lib/query-options/workspaces";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/**
 * The app's review tab keeps the owner’s review rounds and their feedback
 * together. Guest review links only open the selected review points.
 */
export function AppReviewRounds({ gadgetId }: { gadgetId: string }) {
	const context = useOsOperationalContext();
	const [createGuest, setCreateGuest] = useState(false);
	// The API lets only the organization owner send a round.
	const isOwner = context.data?.authority.role === "owner";
	const shares = useQuery({
		...osSharesQueryOptions({ resourceType: "gadget", resourceId: gadgetId }),
		enabled: isOwner,
	});
	if (!isOwner) return null;
	const useLink = shares.data?.items.find(
		(share) => share.role === "use" && shareStatus(share) === "active",
	);
	const guestLinks =
		shares.data?.items.filter((share) => share.role === "viewer") ?? [];
	return (
		<section
			aria-labelledby="app-review-rounds-title"
			className="grid gap-3 border-kumo-line border-t pt-4"
			data-app-review-rounds
		>
			<Text
				as="h3"
				id="app-review-rounds-title"
				role="label"
				tone="strong"
				className="m-0"
			>
				Ask people to review items
			</Text>
			<Text role="label" tone="secondary" className="m-0">
				Pick items from a document and send them to people in your organization
				who have this app's link. They mark each one ready, edit, skip or needs
				checking; their answers show here and never change your document.
			</Text>
			{shares.isPending ? null : shares.isError ? (
				<LoadError
					title="Share links unavailable"
					error={shares.error}
					onRetry={() => void shares.refetch()}
					retrying={shares.isFetching}
				/>
			) : useLink ? (
				<>
					<ReviewFeedbackSummary shareId={useLink.id} />
					<CreateReviewBatch shareId={useLink.id} gadgetId={gadgetId} />
				</>
			) : (
				<Text role="label" tone="secondary" className="m-0">
					First use Share to make a link where people can use the app, then come
					back here.
				</Text>
			)}
			<section
				className="grid gap-3 border-t border-kumo-line pt-3"
				aria-label="Guest design reviews"
			>
				<Text as="h4" role="label" className="m-0">
					Guest design reviews
				</Text>
				<Text as="p" role="body" tone="secondary" className="m-0">
					Anyone with a guest review link can see and comment on the points you
					select. Only you can read their comments. Guests can’t open the app or
					edit the source file.
				</Text>
				{guestLinks.map((link) => (
					<div className="grid gap-2" key={link.id}>
						{shareStatus(link) === "active" ? (
							<Link href={link.url} target="_blank" rel="noopener noreferrer">
								{link.note ?? "Guest review"}
							</Link>
						) : (
							<Text as="p" role="label" className="m-0">
								{link.note ?? "Guest review"} · Link closed
							</Text>
						)}
						<ReviewFeedbackSummary shareId={link.id} />
					</div>
				))}
				{createGuest ? (
					<CreateReviewBatch
						gadgetId={gadgetId}
						onPublished={() => void shares.refetch()}
					/>
				) : (
					<Button
						variant="secondary"
						onClick={() => setCreateGuest(true)}
						className="justify-self-start"
					>
						Prepare a guest review
					</Button>
				)}
			</section>
		</section>
	);
}
