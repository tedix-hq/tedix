import { useEffect, useState } from "react";
import {
	OsGuestReviewDataSchema,
	OsReviewFeedbackSchema,
	type OsGuestReviewBatch,
	type OsReviewFeedback,
} from "@tedix/api-contract/schemas/os-share-reviews";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { LoadingArea } from "@/components/loading-area";
import { shareRequest, ShareRequestError } from "@/lib/share-session-refresh";
import { z } from "zod";

const answerSchema = z.object({ feedback: OsReviewFeedbackSchema });

export function GuestReview({
	batchId,
	sessionToken,
	sharedBy,
	organization,
	embedded,
}: {
	batchId: string;
	sessionToken: string;
	sharedBy?: string | null;
	organization?: string;
	embedded?: boolean;
}) {
	const [attempt, setAttempt] = useState(0);
	const [data, setData] = useState<z.infer<
		typeof OsGuestReviewDataSchema
	> | null>(null);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		let current = true;
		shareRequest("/api/os-shared/review/read", { sessionToken })
			.then((value) => OsGuestReviewDataSchema.parse(value))
			.then((value) => {
				if (current && value.batch.id === batchId) setData(value);
			})
			.catch(() => {
				if (current) setFailed(true);
			});
		return () => {
			current = false;
		};
	}, [batchId, sessionToken, attempt]);

	return (
		<main
			className={
				embedded
					? "grid min-w-0 gap-4"
					: "mx-auto grid w-full max-w-3xl gap-4 px-3 py-6 sm:px-6"
			}
		>
			{failed ? (
				<Alert variant="destructive">
					<AlertTitle>Couldn't open this review</AlertTitle>
					<AlertDescription>
						The link may have expired or been turned off.
						<Button
							variant="secondary"
							onClick={() => {
								setFailed(false);
								setAttempt((value) => value + 1);
							}}
						>
							Try again
						</Button>
					</AlertDescription>
				</Alert>
			) : !data ? (
				<LoadingArea label="Opening review" />
			) : (
				<>
					<header className="grid gap-2">
						<Text as="h1" role="title" className="m-0 wrap-anywhere">
							{data.batch.title}
						</Text>
						<Text as="p" role="body" tone="secondary" className="m-0">
							{sharedBy
								? `${sharedBy}${organization ? ` from ${organization}` : ""}`
								: "The person who shared this review"}{" "}
							can read your comments. Other guests cannot see them.
						</Text>
						<Text as="p" role="body" className="m-0">
							You can comment on the review points below without signing in.
							Your comments don’t change the design.
						</Text>
					</header>
					<Text as="h2" role="section" className="m-0">
						Review points
					</Text>
					<ol className="m-0 grid list-none gap-3 p-0">
						{data.batch.cards.map((card) => (
							<GuestReviewPoint
								key={card.id}
								card={card}
								batch={data.batch}
								sessionToken={sessionToken}
								feedback={data.feedback.find((row) => row.cardId === card.id)}
								preview={data.preview || embedded === true}
							/>
						))}
					</ol>
				</>
			)}
		</main>
	);
}

function GuestReviewPoint({
	card,
	batch,
	sessionToken,
	feedback,
	preview,
}: {
	card: OsGuestReviewBatch["cards"][number];
	batch: OsGuestReviewBatch;
	sessionToken: string;
	feedback: OsReviewFeedback | undefined;
	preview: boolean;
}) {
	const [saved, setSaved] = useState(feedback);
	const [comment, setComment] = useState(feedback?.reason ?? "");
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState(feedback ? "Comment saved." : "");
	const ready = comment.trim().length > 0 && comment.trim() !== saved?.reason;
	const fieldId = `guest-comment-${card.id}`;
	async function save() {
		setBusy(true);
		setMessage("");
		try {
			const value = await shareRequest("/api/os-shared/review/comment", {
				sessionToken,
				batchId: batch.id,
				cardId: card.id,
				expectedRevision: saved?.revision ?? 0,
				comment,
			});
			setSaved(answerSchema.parse(value).feedback);
			setMessage("Comment saved.");
		} catch (error) {
			setMessage(
				error instanceof ShareRequestError && error.status === 409
					? "The review or your saved comment changed. Copy your text, then reload before saving again."
					: "Couldn't save your comment. Check that the link still works and try again.",
			);
		} finally {
			setBusy(false);
		}
	}
	return (
		<li className="min-w-0">
			<Surface className="grid min-w-0 gap-3 p-4">
				<Text as="h3" role="section" className="m-0 wrap-anywhere">
					{card.title}
				</Text>
				{card.relevance && (
					<p className="m-0 whitespace-pre-wrap wrap-anywhere type-tedix-body">
						{card.relevance}
					</p>
				)}
				<Link
					href={card.url}
					target="_blank"
					rel="noopener noreferrer"
					className="w-fit"
				>
					Open design reference
				</Link>
				{card.checks.length > 0 && (
					<ul className="m-0 grid list-disc gap-1 pl-5 type-tedix-body">
						{card.checks.map((check, index) => (
							<li key={index} className="wrap-anywhere">
								{check}
							</li>
						))}
					</ul>
				)}
				{card.evidence.map((source, index) => (
					<Link
						key={index}
						href={source.url}
						target="_blank"
						rel="noopener noreferrer"
						className="w-fit wrap-anywhere"
					>
						{source.label}
					</Link>
				))}
				{preview ? null : (
					<form
						className="grid gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							if (ready && !busy) void save();
						}}
					>
						<label htmlFor={fieldId} className="type-tedix-label">
							Comment on {card.title}
						</label>
						<Textarea
							id={fieldId}
							value={comment}
							maxLength={4000}
							rows={3}
							onChange={(event) => setComment(event.target.value)}
						/>
						<div className="flex flex-wrap items-center gap-2">
							<Button
								type="submit"
								disabled={!ready || busy}
								className="min-h-11"
							>
								{busy ? "Saving…" : "Save comment"}
							</Button>
							<span role="status" className="type-tedix-body">
								{message}
							</span>
						</div>
					</form>
				)}
			</Surface>
		</li>
	);
}
