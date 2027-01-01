import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import type { OsClientShareReviewSchema } from "@tedix/api-contract/schemas/os-share-links";
import { useCallback, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { ClientShareAnswer } from "./client-share-answer";
import { PermanentUrl } from "./share-link-form";
import { sharedOutputContent } from "./share-payload-checks";
import { SharedWorkspaceContents } from "./shared-workspace-contents";
import { SectionHeading } from "./workspace-share-rows";
import { errorText } from "./workspace-share-text";

type Review = z.infer<typeof OsClientShareReviewSchema>;

export function WorkspaceClientShare({ workspaceId }: { workspaceId: string }) {
	const [expanded, setExpanded] = useState(false);
	const [title, setTitle] = useState("");
	const [recipientEmail, setRecipientEmail] = useState("");
	const [selected, setSelected] = useState<string[]>([]);
	const [review, setReview] = useState<Review | null>(null);
	const plan = review?.plan;
	const [success, setSuccess] = useState<string | null>(null);
	const client = useQueryClient();
	const options = osQuery.osShares.shares.client.list.queryOptions({
		input: { workspaceId },
	});
	const shares = useQuery({ ...options, enabled: expanded });
	const refresh = () =>
		client.invalidateQueries({ queryKey: options.queryKey });
	const preview = useMutation({
		...osQuery.osShares.shares.client.preview.mutationOptions(),
		onSuccess: setReview,
	});
	const create = useMutation({
		...osQuery.osShares.shares.client.create.mutationOptions(),
		onSuccess: ({ share }) => {
			setSuccess(share.id);
			setReview(null);
			setTitle("");
			setRecipientEmail("");
			setSelected([]);
			return refresh();
		},
	});
	const revoke = useMutation({
		...osQuery.osShares.shares.revoke.mutationOptions(),
		onSuccess: () => {
			setSuccess(null);
			return refresh();
		},
	});
	const loadPreview = useCallback(
		async (outputId: string) => {
			const file = plan?.files.find(({ id }) => id === outputId);
			if (!file) throw new Error("File is not selected");
			const revision = await osApi.osShares.shares.client.previewFile({
				workspaceId,
				outputId,
				revisionId: file.revisionId,
			});
			return sharedOutputContent({ revision });
		},
		[plan, workspaceId],
	);
	const busy = preview.isPending || create.isPending || revoke.isPending;
	const error = shares.error ?? preview.error ?? create.error ?? revoke.error;

	return (
		<section
			className="grid min-w-0 gap-2 border-kumo-line border-t pt-4"
			aria-label="Client shares"
		>
			<SectionHeading>Client shares</SectionHeading>
			<Text role="body" tone="secondary" className="m-0">
				Share selected Tedix documents, sheets and slides with one client. They
				can read the versions you preview, send feedback and approve each one,
				but not edit. New or changed files stay out, and internal comments
				aren’t shared.
			</Text>
			<div>
				<Button
					size="sm"
					variant="secondary"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? "Hide client shares" : "Share selected files"}
				</Button>
			</div>
			{expanded ? (
				<>
					{shares.isPending ? (
						<Text role="body">Loading client shares…</Text>
					) : null}
					{shares.data?.shares.map(({ share, plan: saved, responses }) => (
						<div
							key={share.id}
							className="grid min-w-0 gap-1 rounded-lg border border-kumo-line p-2"
						>
							<Text role="label" className="wrap-anywhere">
								{saved.title} · {saved.recipientEmail}
								{share.revokedAt ? " · Access revoked" : ""}
							</Text>
							{success === share.id ? (
								<Text role="body" aria-live="polite">
									Share ready. Send this link to the client; they verify their
									email to open it.
								</Text>
							) : null}
							<ul
								className="m-0 grid list-none gap-1 p-0"
								aria-label={`Client answers for ${saved.title}`}
							>
								{saved.files.map((file) => {
									const answer = responses.findLast(
										(row) =>
											row.outputId === file.id &&
											row.revisionId === file.revisionId,
									);
									const current = shares.data.files.find(
										({ id }) => id === file.id,
									);
									const sameVersion = current?.revisionId === file.revisionId;
									return (
										<li key={file.id} className="grid min-w-0">
											<Text role="label" className="wrap-anywhere">
												{file.title}
											</Text>
											{answer ? (
												<ClientShareAnswer
													answer={answer}
													current={sameVersion}
												/>
											) : (
												<Text role="body" tone="secondary">
													No answer yet
												</Text>
											)}
											{current && !sameVersion ? (
												<Text role="caption" tone="secondary">
													The current version is not approved by this share.
												</Text>
											) : null}
										</li>
									);
								})}
							</ul>
							{!share.revokedAt ? (
								<>
									<PermanentUrl
										url={share.url}
										off={Boolean(
											share.disabledAt || share.stoppedByPrivateWorkspace,
										)}
									/>
									<div>
										<Button
											size="sm"
											variant="ghost"
											disabled={busy}
											onClick={() => revoke.mutate({ shareId: share.id })}
										>
											Revoke client access
										</Button>
									</div>
								</>
							) : null}
						</div>
					))}
					{review ? (
						<div className="grid min-w-0 gap-2">
							<Text as="h3" role="section" className="m-0 wrap-anywhere">
								Preview for {review.plan.recipientEmail}
							</Text>
							<Text role="body" className="wrap-anywhere">
								{review.plan.title} · Read only. No access granted yet.
							</Text>
							<SharedWorkspaceContents
								files={review.plan.files}
								apps={[]}
								hiddenFileCount={0}
								noun="folder"
								loadPreview={loadPreview}
							/>
							<div className="flex flex-wrap gap-2">
								<Button
									variant="secondary"
									disabled={busy}
									onClick={() => {
										create.reset();
										preview.reset();
										setReview(null);
									}}
								>
									Edit selection
								</Button>
								<Button
									disabled={busy}
									loading={create.isPending}
									onClick={() => create.mutate({ workspaceId, review })}
								>
									Grant client access
								</Button>
							</div>
						</div>
					) : shares.data ? (
						<form
							className="grid min-w-0 gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								preview.mutate({
									workspaceId,
									title,
									recipientEmail,
									outputIds: selected,
								});
							}}
						>
							<label className="grid gap-1 type-tedix-label">
								Share title
								<Input
									aria-label="Share title"
									required
									maxLength={120}
									value={title}
									onChange={(event) => setTitle(event.target.value)}
									placeholder="Client project plan"
								/>
							</label>
							<label className="grid gap-1 type-tedix-label">
								Client email
								<Input
									aria-label="Client email"
									required
									type="email"
									maxLength={254}
									value={recipientEmail}
									onChange={(event) => setRecipientEmail(event.target.value)}
								/>
							</label>
							<fieldset className="grid min-w-0 gap-1">
								<legend className="type-tedix-label">
									Choose files for this client
								</legend>
								<div className="grid max-h-48 gap-1 overflow-y-auto">
									{shares.data.files.map((file) => (
										<Checkbox
											key={file.id}
											className="min-h-9 wrap-anywhere type-tedix-body"
											label={file.title}
											checked={selected.includes(file.id)}
											disabled={
												busy ||
												(selected.length >= 50 && !selected.includes(file.id))
											}
											onCheckedChange={(checked) =>
												setSelected((ids) =>
													checked
														? [...ids, file.id]
														: ids.filter((id) => id !== file.id),
												)
											}
										/>
									))}
									{shares.data.files.length === 0 ? (
										<Text role="body">
											No eligible files in this workspace.
										</Text>
									) : null}
								</div>
							</fieldset>
							<div>
								<Button
									type="submit"
									disabled={busy || !title.trim() || !selected.length}
									loading={preview.isPending}
								>
									Preview client view
								</Button>
							</div>
						</form>
					) : null}
					{error ? (
						<Text role="body" tone="error" aria-live="polite">
							{errorText(error, "Couldn't change client sharing.")}
						</Text>
					) : null}
				</>
			) : null}
		</section>
	);
}
