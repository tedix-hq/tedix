import { useEffect, useState } from "react";
import {
	OsClientShareResponseSchema,
	OsClientShareResponsesSchema,
	type OsClientShareResponse,
} from "@tedix/api-contract/schemas/os-share-reviews";
import { z } from "zod";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { absoluteTime } from "@/lib/time";
import { shareRequest, ShareRequestError } from "@/lib/share-session-refresh";

const answerSchema = z.object({ response: OsClientShareResponseSchema });

/**
 * The named client's feedback and approval for the file version on screen.
 * They see only what they wrote themselves, and cannot change the file.
 */
export function ClientDraftReview({
	sessionToken,
	outputId,
	revisionId,
}: {
	sessionToken: string;
	outputId: string;
	revisionId: string;
}) {
	const [state, setState] = useState<
		"loading" | "ready" | "preview" | "unavailable"
	>("loading");
	const [saved, setSaved] = useState<OsClientShareResponse>();
	const [comment, setComment] = useState("");
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	useEffect(() => {
		let current = true;
		shareRequest("/api/os-shared/client/responses", { sessionToken })
			.then((value) => OsClientShareResponsesSchema.parse(value))
			.then(({ responses, preview }) => {
				if (!current) return;
				const mine = responses.find(
					(row) => row.outputId === outputId && row.revisionId === revisionId,
				);
				setSaved(mine);
				setComment(mine?.comment ?? "");
				setState(preview ? "preview" : "ready");
			})
			.catch(() => {
				if (current) setState("unavailable");
			});
		return () => {
			current = false;
		};
	}, [sessionToken, outputId, revisionId]);

	async function send(approved: boolean) {
		setBusy(true);
		setMessage("");
		try {
			const value = await shareRequest("/api/os-shared/client/respond", {
				sessionToken,
				outputId,
				revisionId,
				expectedRevision: saved?.revision ?? 0,
				approved,
				comment,
			});
			const { response } = answerSchema.parse(value);
			setSaved(response);
			setComment(response.comment);
		} catch (error) {
			setMessage(
				error instanceof ShareRequestError && error.status === 409
					? "This draft or your answer changed. Copy your text, then reload the page."
					: "Couldn't save. Check that the link still works and try again.",
			);
		} finally {
			setBusy(false);
		}
	}

	if (state === "loading" || state === "unavailable") return null;
	const text = comment.trim();
	const fieldId = `client-feedback-${outputId}`;
	return (
		<Surface
			className="grid min-w-0 gap-2 p-3"
			render={<section aria-label="Your feedback and approval" />}
			data-client-review
		>
			<Text as="p" role="body" className="m-0" aria-live="polite">
				{saved?.approved
					? `You approved this version on ${absoluteTime(saved.updatedAt)}.`
					: saved
						? `You sent feedback on ${absoluteTime(saved.updatedAt)}. This version is not approved.`
						: "You can send feedback on this draft or approve it."}
			</Text>
			{state === "preview" ? (
				<Text as="p" role="label" tone="secondary" className="m-0">
					This is a preview. The client can send feedback and approve here.
				</Text>
			) : (
				<form
					className="grid gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (text && !busy) void send(false);
					}}
				>
					<label htmlFor={fieldId} className="type-tedix-label">
						Feedback for the team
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
							variant="secondary"
							className="min-h-11"
							disabled={
								busy || !text || (!saved?.approved && text === saved?.comment)
							}
						>
							{saved?.approved
								? "Send feedback and withdraw approval"
								: "Send feedback"}
						</Button>
						<Button
							className="min-h-11"
							disabled={
								busy || (saved?.approved === true && text === saved.comment)
							}
							onClick={() => void send(true)}
						>
							Approve this version
						</Button>
					</div>
					<Text as="p" role="label" tone="secondary" className="m-0">
						Your approval covers only the version shown here. The team sees your
						email address, your feedback and when you approved. You can’t change
						the file.
					</Text>
					{message ? (
						<Text
							as="p"
							role="body"
							tone="error"
							className="m-0"
							aria-live="polite"
						>
							{message}
						</Text>
					) : null}
				</form>
			)}
		</Surface>
	);
}
