import { germanCopy } from "@/shared/os-copy-de";
import {
	ImpactSentences,
	UndoNotice,
	useUndoOffer,
} from "./share-change-feedback";
import { shareErrorText, type ShareImpact } from "./share-status";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { FILE_ROLE_LABEL } from "./share-limit-access";
import { KumoSelect } from "@/components/kumo/select";
import type { OsShareFileRole } from "@tedix/api-contract/schemas/os-share-links";
import { osApi, OS_USES_FIXTURES } from "@/lib/api";
import {
	outputDetailQueryOptions,
	shareInviteesQueryOptions,
} from "@/lib/query-options/workspaces";
import { formatDateTime } from "@/lib/time";
import { Prohibit } from "@phosphor-icons/react";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useInviteSuggestions } from "./workspace-invite-people";
import type { useShareFile } from "./share-link-create";

export function FileInviteForm({
	outputId,
	share,
	disabled,
}: {
	outputId: string;
	share: ReturnType<typeof useShareFile>;
	disabled: boolean;
}) {
	const [text, setText] = useState("");
	const [note, setNote] = useState("");
	const [selectedEmail, setSelectedEmail] = useState<string | null>(null);
	const [sampleOutput] = useQueries({
		queries: (OS_USES_FIXTURES ? [outputId] : []).map(outputDetailQueryOptions),
	});
	const content = sampleOutput?.data?.currentRevision.content;
	const sampleCanEdit = Boolean(
		sampleOutput?.data?.output.workspaceId &&
		content?.kind === "document" &&
		!content.file,
	);
	const sampleViewOnly = OS_USES_FIXTURES && !sampleCanEdit;
	const [selectedRole, setRole] = useState<OsShareFileRole>("view");
	const fileRole = sampleViewOnly ? "view" : selectedRole;
	const [shared, setShared] = useState("");
	const person = selectedEmail ?? text.trim();
	const selected = selectedEmail !== null;
	const suggestions = useInviteSuggestions(selected ? "" : text, new Set());
	const choices =
		share.data?.status === "which_person"
			? share.data.people
			: suggestions.people.filter((p) => p.principalKind === "user");
	function change(value: string, email: string | null = null) {
		share.reset();
		setText(value);
		setSelectedEmail(email);
	}
	return (
		<form
			className="grid gap-2"
			aria-label={germanCopy("Share with a person", "Mit einer Person teilen")}
			onSubmit={(event) => {
				event.preventDefault();
				if (!person || disabled) return;
				share.mutate(
					{ person, selected, fileRole, note: note.trim() },
					{
						onSuccess(result) {
							if (result.status === "added") {
								setShared(
									`Shared with ${text.trim()}. They ${FILE_ROLE_LABEL[fileRole].toLowerCase()}.`,
								);
								setText("");
								setNote("");
								setSelectedEmail(null);
								setRole("view");
							}
						},
					},
				);
			}}
		>
			<Input
				aria-label={germanCopy(
					"Name or email address",
					"Name oder E-Mail-Adresse",
				)}
				placeholder={germanCopy(
					"Name or email address",
					"Name oder E-Mail-Adresse",
				)}
				autoComplete="off"
				disabled={disabled}
				value={text}
				onChange={(event) => change(event.target.value)}
			/>
			{share.data?.status === "which_person" && (
				<Text role="label" aria-live="polite">
					Which person do you mean?
				</Text>
			)}
			{choices.map(({ name, email }) => (
				<Button
					key={email}
					type="button"
					variant="ghost"
					className="justify-start truncate"
					disabled={disabled}
					onClick={() => change(name || email, email)}
				>
					{name ? `${name} · ${email}` : email}
				</Button>
			))}
			<Input
				aria-label={germanCopy(
					"Note for your colleague (optional)",
					"Notiz für die eingeladene Person (optional)",
				)}
				placeholder={germanCopy(
					"Add a note (optional)",
					"Notiz hinzufügen (optional)",
				)}
				maxLength={500}
				autoComplete="off"
				disabled={disabled}
				value={note}
				onChange={(event) => setNote(event.target.value)}
			/>
			<div className="flex flex-wrap gap-2">
				<KumoSelect
					aria-label={germanCopy("File access", "Dateizugriff")}
					items={
						OS_USES_FIXTURES
							? {
									view: FILE_ROLE_LABEL.view,
									...(sampleCanEdit ? { edit: FILE_ROLE_LABEL.edit } : {}),
								}
							: FILE_ROLE_LABEL
					}
					value={fileRole}
					disabled={disabled || sampleViewOnly}
					onValueChange={(role) => {
						if (role) setRole(role);
					}}
				/>
				<Button
					type="submit"
					disabled={!person || disabled}
					loading={share.isPending}
				>
					{germanCopy("Share", "Teilen")}
				</Button>
			</div>
			<div aria-live="polite" data-shared-with>
				{share.data?.status === "added" && <Text role="label">{shared}</Text>}
			</div>
			<Text role="caption" tone="secondary">
				{OS_USES_FIXTURES
					? germanCopy(
							"Try kai@example.test. Copy the link and open it with Kai’s sample code. Only workspace documents can be edited in sample data. No email is sent.",
							"Probiere kai@example.test aus. Kopiere den Link und öffne ihn mit Kais Beispielcode. Nur Workspace-Dokumente lassen sich in den Beispieldaten bearbeiten. Es wird keine E-Mail versendet.",
						)
					: germanCopy(
							"Colleagues sign in. Outside guests can only view with an email code.",
							"Teammitglieder melden sich an. Gäste können die Datei nur mit einem E-Mail-Code ansehen.",
						)}
			</Text>
			{share.error && (
				<Text role="label" tone="error" aria-live="polite">
					{shareErrorText(share.error, "Couldn't share this file.")}
				</Text>
			)}
		</form>
	);
}

/** One invited person about to be removed, with what that does. */
type InviteeRemoval = {
	inviteeId: string;
	email: string | null;
	label: string;
	fileRole: OsShareFileRole;
	impact: ShareImpact;
};

/** Who may open an "Only people you invite" link. */
export function InviteList(props: {
	shareId: string;
	noun: string;
	organization: string;
	/** Each colleague may also comment on or edit the file. */
	fileRoles?: boolean;
	hideForm?: boolean;
	/** A person was removed or their role changed. */
	onChanged?: () => void;
}) {
	const queryClient = useQueryClient();
	const inviteesQuery = shareInviteesQueryOptions(props.shareId);
	const invitees = useQuery(inviteesQuery);
	const [email, setEmail] = useState("");
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: inviteesQuery.queryKey });
	const undo = useUndoOffer(() => void refresh());
	/** The person about to be removed, with what the server says it does. */
	const [removal, setRemoval] = useState<InviteeRemoval | null>(null);
	// The list sits at the bottom of a scrolling dialog: bring the question and
	// the suggested colleagues up.
	const suggestionList = useRef<HTMLDivElement>(null);
	const removalQuestion = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (removal)
			removalQuestion.current?.scrollIntoView?.({ block: "nearest" });
	}, [removal]);
	const previewRemoval = useMutation({
		mutationFn: async (
			invitee: Omit<InviteeRemoval, "impact">,
		): Promise<InviteeRemoval> => ({
			...invitee,
			impact: await osApi.osShares.shares.previewChange({
				shareId: props.shareId,
				change: { kind: "removeInvitee", inviteeId: invitee.inviteeId },
			}),
		}),
		onSuccess: setRemoval,
	});
	const add = useMutation({
		mutationFn: () =>
			osApi.osShares.shares.invitees.add({
				shareId: props.shareId,
				email: email.trim(),
			}),
		onSuccess: () => setEmail(""),
		onSettled: () => void refresh(),
	});
	const setRole = useMutation({
		mutationFn: (input: { email: string; fileRole: OsShareFileRole }) =>
			osApi.osShares.shares.invitees.add({ shareId: props.shareId, ...input }),
		onSuccess: () => props.onChanged?.(),
		onSettled: () => refresh(),
	});
	const remove = useMutation({
		mutationFn: (target: InviteeRemoval) =>
			osApi.osShares.shares.invitees.remove({
				shareId: props.shareId,
				inviteeId: target.inviteeId,
			}),
		onSuccess: (_result, target) => {
			setRemoval(null);
			props.onChanged?.();
			const removedEmail = target.email;
			// Adding the same address back restores exactly what was removed.
			undo.show(
				removedEmail
					? {
							text: target.impact.keepThroughWorkspace
								? `Removed ${target.label}. They can still open this ${props.noun} through the workspace.`
								: `Removed ${target.label}.`,
							run: () =>
								osApi.osShares.shares.invitees.add({
									shareId: props.shareId,
									email: removedEmail,
									...(target.fileRole === "view"
										? {}
										: { fileRole: target.fileRole }),
								}),
						}
					: null,
			);
		},
		onSettled: () => void refresh(),
	});
	const items = invitees.data?.items ?? [];
	const suggestions = useInviteSuggestions(
		props.hideForm ? "" : email,
		new Set(items.flatMap((item) => (item.userId ? [item.userId] : []))),
	).people.filter(
		(person) =>
			person.principalKind === "user" && person.email !== email.trim(),
	);
	useEffect(() => {
		if (suggestions.length)
			suggestionList.current?.scrollIntoView?.({ block: "nearest" });
	}, [suggestions.length]);
	return (
		<section
			className="grid gap-2"
			aria-label={germanCopy("Invited people", "Eingeladene Personen")}
			data-share-invitees
		>
			<Text as="h3" role="label" tone="strong" className="m-0">
				{germanCopy("Invited people", "Eingeladene Personen")}
			</Text>
			{!props.hideForm && (
				<>
					<Text as="p" tone="secondary" className="m-0">
						{props.fileRoles
							? "Invitees don’t need a Tedix account to view. People in your organization can also comment or edit, in this file only."
							: "Invitees don’t need a Tedix account."}
					</Text>
					<form
						className="flex gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							if (email.trim()) add.mutate();
						}}
					>
						<Input
							aria-label={germanCopy(
								"Email address to invite",
								"E-Mail-Adresse für die Einladung",
							)}
							type="email"
							autoComplete="off"
							placeholder={germanCopy(
								"Colleague’s name, or any email address",
								"Name oder E-Mail-Adresse",
							)}
							value={email}
							onChange={(event) => setEmail(event.target.value)}
							className="min-w-0 flex-1"
						/>
						<Button
							type="submit"
							variant="secondary"
							loading={add.isPending}
							disabled={!email.trim() || add.isPending}
						>
							Add
						</Button>
					</form>
					<div ref={suggestionList} className="grid empty:hidden">
						{suggestions.map((person) => (
							<Button
								key={person.userId}
								type="button"
								variant="ghost"
								className="justify-start truncate"
								onClick={() => setEmail(person.email)}
							>
								{person.name
									? `${person.name} · ${person.email}`
									: person.email}
							</Button>
						))}
					</div>
					{add.isError ? (
						<Text role="label" tone="error" className="m-0" aria-live="polite">
							{shareErrorText(add.error, "Couldn't add that person.")}
						</Text>
					) : null}
				</>
			)}
			{setRole.isError ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{shareErrorText(setRole.error, "Couldn't change that.")}
				</Text>
			) : null}
			{invitees.isPending ? (
				<Skeleton
					className="h-4 w-32"
					role="status"
					aria-label={germanCopy(
						"Loading invited people",
						"Eingeladene Personen werden geladen",
					)}
				/>
			) : null}
			{invitees.isError ? (
				<LoadError
					title="Couldn't load invited people"
					error={invitees.error}
					onRetry={() => invitees.refetch()}
					retrying={invitees.isFetching}
				/>
			) : null}
			{invitees.isSuccess && items.length === 0 ? (
				<Text role="label" tone="secondary" className="m-0">
					Nobody yet. Add the people who should open this link.
				</Text>
			) : null}
			{items.length > 0 ? (
				<ul className="m-0 grid list-none divide-y divide-kumo-line p-0">
					{items.map((invitee) => {
						const label = invitee.name ?? invitee.email ?? "Someone";
						return (
							<li
								key={invitee.id}
								className="flex min-h-10 items-center gap-2"
								data-share-invitee={invitee.id}
							>
								<Text
									as="span"
									role="body"
									className="m-0 min-w-0 flex-1 truncate"
								>
									{label}
								</Text>
								{props.fileRoles && invitee.userId && invitee.email ? (
									<KumoSelect
										aria-label={`What ${label} can do`}
										size="sm"
										className="w-36 shrink-0"
										disabled={setRole.isPending}
										value={
											setRole.isPending &&
											setRole.variables.email === invitee.email
												? setRole.variables.fileRole
												: invitee.fileRole
										}
										onValueChange={(fileRole) => {
											if (fileRole && fileRole !== invitee.fileRole)
												setRole.mutate({ email: invitee.email!, fileRole });
										}}
										items={FILE_ROLE_LABEL}
									/>
								) : null}
								<Button
									variant="ghost"
									size="sm"
									aria-label={`Remove ${label}`}
									disabled={remove.isPending || previewRemoval.isPending}
									onClick={() =>
										previewRemoval.mutate({
											inviteeId: invitee.id,
											email: invitee.email,
											label,
											fileRole: invitee.fileRole,
										})
									}
								>
									Remove
								</Button>
							</li>
						);
					})}
				</ul>
			) : null}
			{invitees.data?.opens?.length ? (
				<div
					className="grid gap-1"
					aria-label={germanCopy("Link opens", "Linkaufrufe")}
				>
					<Text as="h3" role="label">
						Opened by
					</Text>
					{/* A second device or a reload in the same minute reads as one. */}
					{[
						...new Map(
							invitees.data.opens.map((open) => {
								const at = formatDateTime(new Date(open.openedAt));
								return [`${open.email} ${at}`, { ...open, at }];
							}),
						),
					].map(([key, open]) => (
						<Text as="p" key={key} className="m-0">
							{items.find((item) => item.email === open.email)?.name ??
								open.email}{" "}
							· <time dateTime={open.openedAt}>{open.at}</time>
						</Text>
					))}
				</div>
			) : null}
			{removal ? (
				<div ref={removalQuestion}>
					<Alert variant="warning" data-share-remove-invitee>
						<Prohibit aria-hidden />
						<AlertTitle>Remove {removal.label}?</AlertTitle>
						<AlertDescription className="space-y-3">
							<ImpactSentences
								impact={removal.impact}
								noun={props.noun}
								organization={props.organization}
								person
							/>
							<p className="m-0">
								You can undo this right after, or invite them again later.
							</p>
							<div className="flex flex-wrap gap-2">
								<Button
									size="sm"
									variant="destructive"
									loading={remove.isPending}
									onClick={() => remove.mutate(removal)}
								>
									Remove
								</Button>
								<Button
									size="sm"
									variant="ghost"
									onClick={() => setRemoval(null)}
								>
									Keep
								</Button>
							</div>
						</AlertDescription>
					</Alert>
				</div>
			) : null}
			<UndoNotice undo={undo} />
			{remove.isError || previewRemoval.isError ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{shareErrorText(
						remove.error ?? previewRemoval.error,
						"Couldn't remove that person.",
					)}
				</Text>
			) : null}
		</section>
	);
}
