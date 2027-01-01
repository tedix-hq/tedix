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
import { germanCopy } from "@/shared/os-copy-de";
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
			aria-label={germanCopy("Client shares", "Kundenfreigaben")}
		>
			<SectionHeading>
				{germanCopy("Client shares", "Kundenfreigaben")}
			</SectionHeading>
			<Text role="body" tone="secondary" className="m-0">
				{germanCopy(
					"Share selected Tedix documents, sheets and slides with one client. They can read the versions you preview, send feedback and approve each one, but not edit. New or changed files stay out, and internal comments aren’t shared.",
					"Teile ausgewählte Tedix-Dokumente, Tabellen und Folien mit einem Kunden. Er kann die Versionen lesen, die du in der Vorschau siehst, Rückmeldung geben und jede freigeben, aber nichts ändern. Neue oder geänderte Dateien bleiben außen vor, interne Kommentare werden nicht geteilt.",
				)}
			</Text>
			<div>
				<Button
					size="sm"
					variant="secondary"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded
						? germanCopy("Hide client shares", "Kundenfreigaben ausblenden")
						: germanCopy("Share selected files", "Ausgewählte Dateien teilen")}
				</Button>
			</div>
			{expanded ? (
				<>
					{shares.isPending ? (
						<Text role="body">
							{germanCopy(
								"Loading client shares…",
								"Kundenfreigaben werden geladen …",
							)}
						</Text>
					) : null}
					{shares.data?.shares.map(({ share, plan: saved, responses }) => (
						<div
							key={share.id}
							className="grid min-w-0 gap-1 rounded-lg border border-kumo-line p-2"
						>
							<Text role="label" className="wrap-anywhere">
								{saved.title} · {saved.recipientEmail}
								{share.revokedAt
									? germanCopy(" · Access revoked", " · Zugriff entzogen")
									: ""}
							</Text>
							{success === share.id ? (
								<Text role="body" aria-live="polite">
									{germanCopy(
										"Share ready. Send this link to the client; they verify their email to open it.",
										"Die Freigabe ist bereit. Schick dem Kunden diesen Link; vor dem Öffnen bestätigt er seine E-Mail-Adresse.",
									)}
								</Text>
							) : null}
							<ul
								className="m-0 grid list-none gap-1 p-0"
								aria-label={germanCopy(
									`Client answers for ${saved.title}`,
									`Antworten des Kunden zu ${saved.title}`,
								)}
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
													{germanCopy("No answer yet", "Noch keine Antwort")}
												</Text>
											)}
											{current && !sameVersion ? (
												<Text role="caption" tone="secondary">
													{germanCopy(
														"The current version is not approved by this share.",
														"Die aktuelle Version ist über diese Freigabe nicht freigegeben.",
													)}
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
											{germanCopy(
												"Revoke client access",
												"Kundenzugriff entziehen",
											)}
										</Button>
									</div>
								</>
							) : null}
						</div>
					))}
					{review ? (
						<div className="grid min-w-0 gap-2">
							<Text as="h3" role="section" className="m-0 wrap-anywhere">
								{germanCopy("Preview for", "Vorschau für")}{" "}
								{review.plan.recipientEmail}
							</Text>
							<Text role="body" className="wrap-anywhere">
								{review.plan.title} ·{" "}
								{germanCopy(
									"Read only. No access granted yet.",
									"Nur Lesen. Noch kein Zugriff erteilt.",
								)}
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
									{germanCopy("Edit selection", "Auswahl ändern")}
								</Button>
								<Button
									disabled={busy}
									loading={create.isPending}
									onClick={() => create.mutate({ workspaceId, review })}
								>
									{germanCopy("Grant client access", "Kundenzugriff erteilen")}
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
								{germanCopy("Share title", "Titel der Freigabe")}
								<Input
									aria-label={germanCopy("Share title", "Titel der Freigabe")}
									required
									maxLength={120}
									value={title}
									onChange={(event) => setTitle(event.target.value)}
									placeholder={germanCopy(
										"Client project plan",
										"Projektplan für den Kunden",
									)}
								/>
							</label>
							<label className="grid gap-1 type-tedix-label">
								{germanCopy("Client email", "E-Mail des Kunden")}
								<Input
									aria-label={germanCopy("Client email", "E-Mail des Kunden")}
									required
									type="email"
									maxLength={254}
									value={recipientEmail}
									onChange={(event) => setRecipientEmail(event.target.value)}
								/>
							</label>
							<fieldset className="grid min-w-0 gap-1">
								<legend className="type-tedix-label">
									{germanCopy(
										"Choose files for this client",
										"Dateien für diesen Kunden wählen",
									)}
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
											{germanCopy(
												"No eligible files yet. Add a document, sheet or slides to this workspace first.",
												"Noch keine passenden Dateien. Lege zuerst ein Dokument, eine Tabelle oder Folien in diesem Arbeitsbereich an.",
											)}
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
									{germanCopy(
										"Preview client view",
										"Ansicht des Kunden prüfen",
									)}
								</Button>
							</div>
						</form>
					) : null}
					{error ? (
						<Text role="body" tone="error" aria-live="polite">
							{errorText(
								error,
								germanCopy(
									"Couldn't change client sharing.",
									"Die Kundenfreigabe konnte nicht geändert werden.",
								),
							)}
						</Text>
					) : null}
				</>
			) : null}
		</section>
	);
}
