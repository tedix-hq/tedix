import { FILE_ROLE_LABEL } from "@/components/share-limit-access";
import { Globe, UsersThree } from "@phosphor-icons/react";
import { useQueries, useQuery } from "@tanstack/react-query";
import type {
	OsShareInvitee,
	OsShareLink,
} from "@tedix/api-contract/schemas/os-share-links";
import type { OsCollaborator } from "@tedix/api-contract/schemas/os-collaborators";
import type { ReactNode } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { germanCopy } from "@/shared/os-copy-de";
import { LoadingArea } from "@/components/loading-area";
import { ShareLinksPanel } from "@/components/share-links-panel";
import { shareStatus } from "@/components/share-status";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import {
	osSharesQueryOptions,
	outputDetailQueryOptions,
	shareInviteesQueryOptions,
	workspaceCollaboratorsQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	isInOutputFolder,
	outputFolderName,
} from "@tedix/api-contract/utils/os-output-folder";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { PersonRow, SectionHeading } from "./workspace-share-rows";
import { personLabel, ROLE_LABEL } from "./workspace-share-text";

/** Files and apps are both "diese …" in German. */
export const germanNoun = (noun: string) => (noun === "app" ? "App" : "Datei");

/** The app or file open in the workspace when Share is pressed. */
export type WorkspaceShareItem = {
	type: "gadget" | "output";
	id: string;
	/** Opens the app's Review tab, where review rounds are sent. */
	onOpenReview?: () => void;
};

/** Links to the open app or file alone, inside the same dialog. */
export function ItemLinks(props: {
	workspaceId: string;
	visibility?: "org" | "private";
	item: WorkspaceShareItem;
	noun: string;
	onOpenReview?: () => void;
}) {
	const { item } = props;
	const gadget = useQuery({
		...canvasGadgetDetailQueryOptions(props.workspaceId, item.id),
		enabled: item.type === "gadget",
	});
	const output = useQuery({
		...outputDetailQueryOptions(item.id),
		enabled: item.type === "output",
	});
	const itemQuery = item.type === "gadget" ? gadget : output;
	const whoHasAccess = (invitedPeople: ReactNode) => (
		<ItemAccess
			workspaceId={props.workspaceId}
			visibility={props.visibility}
			item={item}
			noun={props.noun}
			invitedPeople={invitedPeople}
		/>
	);
	return (
		<div className="grid gap-4" data-share-open-item>
			{(item.type !== "output" || output.data?.output.kind !== "sheet") && (
				<Text role="label" tone="secondary" className="m-0">
					{germanCopy(
						`Share this ${props.noun} alone, without the rest of the workspace.`,
						`Teile nur diese ${germanNoun(props.noun)}, ohne den Rest des Arbeitsbereichs.`,
					)}
				</Text>
			)}
			{itemQuery.isError ? (
				<LoadError
					title={germanCopy(
						`This ${props.noun} could not be loaded`,
						`Diese ${germanNoun(props.noun)} konnte nicht geladen werden`,
					)}
					error={itemQuery.error}
					onRetry={() => void itemQuery.refetch()}
					retrying={itemQuery.isFetching}
				/>
			) : itemQuery.isPending ? (
				<LoadingArea className="h-16" size="base" />
			) : item.type === "gadget" && gadget.data ? (
				<ShareLinksPanel
					resourceType="gadget"
					resourceId={gadget.data.gadget.id}
					currentRevisionId={gadget.data.currentRevision?.id}
					onOpenReview={props.onOpenReview}
					whoHasAccess={whoHasAccess}
				/>
			) : item.type === "output" && output.data ? (
				<ShareLinksPanel
					outputId={item.id}
					outputKind={output.data.output.kind}
					noun={props.noun}
					currentRevisionId={output.data.currentRevision.id}
					whoHasAccess={whoHasAccess}
				/>
			) : null}
		</div>
	);
}

const throughWorkspace = () =>
	germanCopy("Through the workspace", "Über den Arbeitsbereich");
const throughLink = () => germanCopy("Through this link", "Über diesen Link");

function sameInvitedPerson(
	a: Pick<OsShareInvitee, "userId" | "email">,
	b: Pick<OsShareInvitee, "userId" | "email">,
) {
	return (
		(a.userId !== null && a.userId === b.userId) ||
		(a.email !== null &&
			b.email !== null &&
			a.email.toLowerCase() === b.email.toLowerCase())
	);
}

export type ItemAccessRow = {
	key: string;
	name: string;
	detail?: string;
	group?: "organization" | "anyone";
	/** How this person or group reaches the file or app. */
	through: string;
};

/**
 * Everyone who can open one file or app, each with how they reach it:
 * through the workspace it is in, through its own link, or both. A link that
 * is off, stopped or expired reaches nobody.
 */
function itemAccessRows(input: {
	itemType: WorkspaceShareItem["type"];
	visibility?: "org" | "private";
	organization: string;
	sharing?: {
		ownerName: string | null;
		collaborators: readonly OsCollaborator[];
	};
	link?: Pick<OsShareLink, "access" | "role"> | null;
	invitees?: readonly OsShareInvitee[];
	/** People invited to a shared folder the file is in. */
	folders?: readonly {
		name: string;
		invitees: readonly OsShareInvitee[];
	}[];
}): ItemAccessRow[] {
	const rows: ItemAccessRow[] = [];
	if (input.sharing?.ownerName)
		rows.push({
			key: "owner",
			name: input.sharing.ownerName,
			detail: germanCopy("Owner", "Inhaber"),
			through: throughWorkspace(),
		});
	if (input.visibility === "org")
		rows.push({
			key: "organization",
			name: germanCopy(
				`Everyone in ${input.organization}`,
				`Alle in ${input.organization}`,
			),
			group: "organization",
			through: throughWorkspace(),
		});
	// A person who may only use the workspace's apps does not open its files.
	const members = (input.sharing?.collaborators ?? []).filter(
		(person) => input.itemType === "gadget" || person.role === "build",
	);
	const invitees =
		input.link?.access === "invited" ? (input.invitees ?? []) : [];
	const invited = (person: OsCollaborator) =>
		invitees.some((invitee) => sameInvitedPerson(invitee, person));
	for (const person of members)
		rows.push({
			key: `member:${person.userId}`,
			name: personLabel(person),
			detail: ROLE_LABEL[person.role],
			through: invited(person)
				? germanCopy(
						"Through the workspace and this link",
						"Über den Arbeitsbereich und diesen Link",
					)
				: throughWorkspace(),
		});
	for (const folder of input.folders ?? [])
		for (const invitee of folder.invitees)
			if (
				![...members, ...invitees].some((person) =>
					sameInvitedPerson(person, invitee),
				)
			)
				rows.push({
					key: `folder:${invitee.id}`,
					name:
						invitee.name ?? invitee.email ?? germanCopy("Someone", "Jemand"),
					detail: invitee.name && invitee.email ? invitee.email : undefined,
					through: germanCopy(
						`${FILE_ROLE_LABEL.view} · Through the folder “${folder.name}”`,
						`${germanCopy(FILE_ROLE_LABEL.view, "Kann ansehen")} · Über den Ordner „${folder.name}“`,
					),
				});
	if (!input.link) return rows;
	if (input.link.access === "anyone_with_link")
		rows.push({
			key: "anyone",
			name: germanCopy("Anyone with the link", "Alle mit dem Link"),
			group: "anyone",
			through: throughLink(),
		});
	else if (input.link.access === "organization") {
		if (input.visibility !== "org")
			rows.push({
				key: "link-organization",
				name: germanCopy(
					`People in ${input.organization}`,
					`Mitglieder von ${input.organization}`,
				),
				group: "organization",
				through: throughLink(),
			});
	} else
		for (const invitee of invitees) {
			if (members.some((person) => sameInvitedPerson(invitee, person)))
				continue;
			rows.push({
				key: `invitee:${invitee.id}`,
				name: invitee.name ?? invitee.email ?? germanCopy("Someone", "Jemand"),
				detail: invitee.name && invitee.email ? invitee.email : undefined,
				through:
					input.itemType === "output"
						? `${FILE_ROLE_LABEL[invitee.fileRole]} · ${throughLink()}`
						: throughLink(),
			});
		}
	return rows;
}

/** Who can open an item now, and how, before its link's settings. */
function ItemAccess(props: {
	workspaceId: string;
	visibility?: "org" | "private";
	item: WorkspaceShareItem;
	noun: string;
	/** The invited people with their controls, listed here instead of as rows. */
	invitedPeople?: ReactNode;
}) {
	const { item, noun } = props;
	const organization =
		useOsOperationalContext().data?.organization.name ?? "your organization";
	const sharing = useQuery(
		workspaceCollaboratorsQueryOptions(props.workspaceId),
	);
	const shares = useQuery(
		osSharesQueryOptions({ resourceType: item.type, resourceId: item.id }),
	);
	// Only a link that opens right now gives anyone access.
	const link =
		(shares.data?.items ?? []).find(
			(share) => shareStatus(share) === "active",
		) ?? null;
	const invitees = useQuery({
		...shareInviteesQueryOptions(link?.id ?? ""),
		enabled: link?.access === "invited",
	});
	const file = useQuery({
		...outputDetailQueryOptions(item.id),
		enabled: item.type === "output",
	});
	const folderPath = file.data?.output.folderPath;
	const folderShares = useQuery({
		...osSharesQueryOptions({
			resourceType: "folder",
			resourceId: props.workspaceId,
		}),
		enabled: Boolean(folderPath),
	});
	const folders = (folderShares.data?.items ?? []).filter(
		(share) =>
			shareStatus(share) === "active" &&
			isInOutputFolder(folderPath, share.folderPath),
	);
	const folderInvitees = useQueries({
		queries: folders.map((share) => shareInviteesQueryOptions(share.id)),
	});
	const rows = itemAccessRows({
		itemType: item.type,
		visibility: props.visibility,
		organization,
		sharing: sharing.data,
		link,
		invitees: invitees.data?.items,
		folders: folders.map((share, index) => ({
			name: outputFolderName(share.folderPath),
			invitees: folderInvitees[index]?.data?.items ?? [],
		})),
	});
	// A partial list could wrongly say nobody else can open the item.
	const inviteesNeeded = link?.access === "invited";
	const needed = [
		sharing,
		shares,
		...(inviteesNeeded ? [invitees] : []),
		...(item.type === "output" ? [file] : []),
		...(folderPath ? [folderShares] : []),
		...folderInvitees,
	];
	const failed = needed.find((query) => query.isError);
	const pending = needed.some((query) => query.isPending);
	const heading = (
		<SectionHeading
			learnMore={{
				label: germanCopy("About access", "Über den Zugriff"),
				text: germanCopy(
					`People in the workspace open this ${noun} there. Its own link lets others open this ${noun} alone: they never see the workspace's other files, its chat or its members.`,
					`Mitglieder des Arbeitsbereichs öffnen diese ${germanNoun(noun)} dort. Der eigene Link öffnet nur diese ${germanNoun(noun)}: Andere Dateien, der Chat und die Mitglieder bleiben verborgen.`,
				),
			}}
		>
			{germanCopy("Who has access", "Wer Zugriff hat")}
		</SectionHeading>
	);
	return (
		<section
			className="grid gap-1 border-kumo-line border-y py-4"
			aria-label={germanCopy("Who has access", "Wer Zugriff hat")}
			data-item-access
		>
			{heading}
			{failed ? (
				<LoadError
					title={germanCopy(
						`Who has access to this ${noun} could not be loaded`,
						`Wer Zugriff auf diese ${germanNoun(noun)} hat, konnte nicht geladen werden`,
					)}
					error={failed.error}
					onRetry={() => {
						for (const query of needed) if (query.isError) void query.refetch();
					}}
					retrying={needed.some((query) => query.isFetching)}
				/>
			) : pending ? (
				<LoadingArea className="h-16" size="base" />
			) : (
				<ul className="m-0 grid list-none p-0">
					{rows
						.filter(
							(row) => !props.invitedPeople || !row.key.startsWith("invitee:"),
						)
						.map((row) => (
							<PersonRow
								key={row.key}
								name={row.name}
								detail={row.detail}
								icon={
									row.group === "organization" ? (
										<UsersThree size={12} />
									) : row.group === "anyone" ? (
										<Globe size={12} />
									) : undefined
								}
								trailing={
									<Text as="span" role="label" tone="secondary">
										{row.through}
									</Text>
								}
							/>
						))}
				</ul>
			)}
			{props.invitedPeople}
			{failed || pending || link || folders.length ? null : (
				<Text role="label" tone="secondary" className="m-0">
					{germanCopy(
						`Nobody outside the workspace can open this ${noun}.`,
						`Niemand außerhalb des Arbeitsbereichs kann diese ${germanNoun(noun)} öffnen.`,
					)}
				</Text>
			)}
		</section>
	);
}
