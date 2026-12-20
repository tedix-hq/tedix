import {
	DotsThree,
	LinkSimple,
	PencilSimple,
	Prohibit,
} from "@phosphor-icons/react";
import type { OsCollaboratorRole } from "@tedix/api-contract/schemas/os-collaborators";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import type { useWorkspaceAccess } from "@/hooks/use-workspace-access";
import { relativeTime } from "@/lib/time";
import {
	LinkSettingsForm,
	RoleSelect,
	ROW_CLASS,
} from "./workspace-share-rows";
import { errorText, personLabel, ROLE_LABEL } from "./workspace-share-text";

type LinkSectionState = ReturnType<typeof useWorkspaceAccess>["linkSection"];

export function NamedLinkForm({
	role,
	roleOptions,
	linkName,
	createLink,
	setLinkName,
	setStagedRole,
}: Pick<
	LinkSectionState,
	"roleOptions" | "linkName" | "createLink" | "setLinkName" | "setStagedRole"
> & { role: OsCollaboratorRole }) {
	return (
		<Surface
			render={<form />}
			className="grid gap-2 p-3"
			data-new-link
			onSubmit={(event) => {
				event.preventDefault();
				createLink.mutate({ role, label: linkName });
			}}
		>
			<Text as="span" role="label" tone="strong" className="m-0">
				Name this link
			</Text>
			<div className="flex flex-col gap-2 sm:flex-row">
				<Input
					aria-label="Name this link"
					autoFocus
					maxLength={120}
					placeholder="For example: Reviewers"
					value={linkName}
					onChange={(event) => setLinkName(event.target.value)}
					className="min-w-0 flex-1"
				/>
				{roleOptions.length > 1 ? (
					<RoleSelect
						ariaLabel="Role for people with this link"
						value={role}
						options={roleOptions}
						onChange={setStagedRole}
					/>
				) : null}
			</div>
			<Text role="label" tone="secondary" className="m-0">
				A named link is separate from your own link, so you can turn it off
				later without affecting anyone else.
			</Text>
			<div className="flex flex-wrap gap-2">
				<Button
					type="submit"
					size="sm"
					loading={createLink.isPending}
					disabled={!linkName.trim()}
				>
					<LinkSimple size={14} /> Create link
				</Button>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					disabled={createLink.isPending}
					onClick={() => {
						setStagedRole(null);
						setLinkName("");
					}}
				>
					Cancel
				</Button>
			</div>
		</Surface>
	);
}

export function WorkspaceShareLinkList({
	busy,
	roleOptions,
	links,
	highlighted,
	you,
	copyLink,
	updateLink,
	setEditingLinkId,
	preview,
	editingLinkId,
}: Pick<
	LinkSectionState,
	| "busy"
	| "roleOptions"
	| "links"
	| "highlighted"
	| "you"
	| "copyLink"
	| "updateLink"
	| "setEditingLinkId"
	| "preview"
	| "editingLinkId"
>) {
	if (links.length === 0) return null;

	return (
		<ul className="m-0 grid list-none p-0" data-share-link-list>
			{links.map((link) => (
				<li
					key={link.id}
					className={`grid gap-2 ${ROW_CLASS}${highlighted.has(link.id) ? " bg-kumo-tint" : ""}`}
					data-share-link={link.id}
					data-highlighted={highlighted.has(link.id) || undefined}
				>
					<div className="flex min-h-10 items-center gap-2">
						<LinkSimple size={14} className="shrink-0 text-kumo-subtle" />
						<span className="grid min-w-0 flex-1">
							<Text as="span" role="body" className="truncate">
								{link.label ??
									(link.createdBy.userId === you?.userId
										? "Your link"
										: "Link with sign-in")}
							</Text>
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="truncate"
							>
								{[
									ROLE_LABEL[link.role],
									`made by ${personLabel(link.createdBy)}`,
									relativeTime(link.createdAt),
								]
									.filter(Boolean)
									.join(" · ")}
							</Text>
						</span>
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										size="icon-sm"
										variant="ghost"
										aria-label={`Options for ${link.label ?? "link"}`}
										disabled={busy || copyLink.isPending}
									/>
								}
							>
								<DotsThree size={16} weight="bold" />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								<DropdownMenuItem onClick={() => copyLink.mutate(link.id)}>
									<LinkSimple size={14} /> Copy link
								</DropdownMenuItem>
								{link.canEdit ? (
									<DropdownMenuItem
										onClick={() => {
											updateLink.reset();
											setEditingLinkId(link.id);
										}}
									>
										<PencilSimple size={14} /> Edit settings
									</DropdownMenuItem>
								) : null}
								{link.canRevoke ? (
									<DropdownMenuItem
										variant="destructive"
										onClick={() =>
											preview.mutate({
												target: { kind: "link", linkId: link.id },
												label: link.label ?? "this link",
											})
										}
									>
										<Prohibit size={14} /> Turn off
									</DropdownMenuItem>
								) : null}
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
					{editingLinkId === link.id ? (
						<LinkSettingsForm
							link={link}
							roleOptions={roleOptions}
							pending={updateLink.isPending}
							error={
								updateLink.isError
									? errorText(updateLink.error, "Couldn't save the link.")
									: null
							}
							onSave={(settings) =>
								updateLink.mutate({ linkId: link.id, ...settings })
							}
							onCancel={() => setEditingLinkId(null)}
						/>
					) : null}
				</li>
			))}
		</ul>
	);
}
