import { Globe, LinkSimple, Lock, UsersThree } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import {
	LimitAccessForm,
	limitRoleOptions,
	LinkCeiling,
} from "@/components/share-limit-access";
import {
	FreshLink,
	LinkCopyStatus,
	PermanentUrl,
} from "@/components/share-link-form";
import type { useWorkspaceAccess } from "@/hooks/use-workspace-access";
import {
	NamedLinkForm,
	WorkspaceShareLinkList,
} from "./workspace-access-link-controls";
import {
	type AccessChoice,
	OWN_LINK,
	ROLE_VERB,
} from "./workspace-access-types";
import { ShareLinkOpens } from "./share-link-opens";
import { SectionHeading } from "./workspace-share-rows";
import { errorText } from "./workspace-share-text";

export function LinkSection({
	visibility,
	organization,
	access,
	chooseAccess,
	busy,
	data,
	canManage,
	accessLabel,
	roleOptions,
	isPrivate,
	newestLink,
	freshUrl,
	stagedRole,
	copyOwnLink,
	copiedLinkId,
	linkCopy,
	linkName,
	createLink,
	setLinkName,
	setStagedRole,
	setFreshUrl,
	publicUrl,
	activePublic,
	canLimitLinks,
	limitingPublic,
	setLimitingPublic,
	publicLimits,
	links,
	highlighted,
	you,
	copyLink,
	updateLink,
	setEditingLinkId,
	preview,
	editingLinkId,
	publicToggle,
	setVisibility,
	everyone,
}: ReturnType<typeof useWorkspaceAccess>["linkSection"]) {
	return (
		<section
			className="grid grid-cols-1 gap-2 border-kumo-line border-t pt-4"
			aria-label="General access"
			data-general-access
		>
			<SectionHeading
				learnMore={{
					label: "About links",
					text: "A link with sign-in adds people at that role once they open it. The no-sign-in link shows the documents, sheets, slides and apps, read-only, never how they are built. Copy link gives you your own link for this workspace every time, with a fresh address; addresses you copied before keep working. A named link is a separate one for a group you may want to turn off on its own.",
				}}
			>
				General access
			</SectionHeading>
			<div className="flex flex-wrap items-center gap-2">
				{access !== "restricted" ? (
					<Globe size={16} className="shrink-0 text-kumo-subtle" />
				) : visibility === "org" ? (
					<UsersThree size={16} className="shrink-0 text-kumo-subtle" />
				) : (
					<Lock size={16} className="shrink-0 text-kumo-subtle" />
				)}
				<Select
					value={access}
					onValueChange={(value) => chooseAccess(value as AccessChoice)}
				>
					<SelectTrigger
						aria-label="General access"
						className="h-auto min-w-0 flex-1 py-2 data-[size=default]:h-auto"
						disabled={busy || !data || !canManage}
					>
						<SelectValue className="overflow-visible text-clip wrap-anywhere whitespace-normal">
							{accessLabel[access]}
						</SelectValue>
					</SelectTrigger>
					<SelectContent
						alignItemWithTrigger={false}
						className="max-w-[var(--available-width)] wrap-anywhere"
					>
						<SelectItem value="restricted">{accessLabel.restricted}</SelectItem>
						{roleOptions.map((role) => (
							<SelectItem key={role} value={`link:${role}`}>
								Anyone with the link can {ROLE_VERB[role]}
							</SelectItem>
						))}
						{isPrivate ? null : (
							<SelectItem value="public">{accessLabel.public}</SelectItem>
						)}
					</SelectContent>
				</Select>
				{newestLink && !freshUrl && !stagedRole && access !== "public" ? (
					<Button
						variant="secondary"
						size="sm"
						loading={copyOwnLink.isPending}
						disabled={copyOwnLink.isPending}
						onClick={() => copyOwnLink.mutate(newestLink.role)}
					>
						<LinkSimple size={14} />{" "}
						{copiedLinkId === OWN_LINK && linkCopy.state === "copied"
							? "Copied"
							: "Copy link"}
					</Button>
				) : null}
			</div>
			{visibility === "org" ? (
				<Text
					as="p"
					role="label"
					tone="secondary"
					className="m-0 wrap-anywhere"
					data-organization-access
				>
					Everyone in {organization} can build here without a link. Links and
					invites are for people outside {organization}.
				</Text>
			) : null}
			{data?.isOwner && visibility && access !== "public" ? (
				<div className="flex flex-wrap items-center gap-2" data-visibility>
					{isPrivate ? (
						<Text as="p" role="label" tone="secondary" className="m-0">
							Only you and people you invite can open this workspace.
						</Text>
					) : null}
					<Button
						size="sm"
						variant="secondary"
						loading={setVisibility.isPending}
						disabled={busy}
						onClick={() => setVisibility.mutate(isPrivate ? "org" : "private")}
					>
						{isPrivate ? <UsersThree size={14} /> : <Lock size={14} />}{" "}
						{isPrivate ? `Share with everyone in ${everyone}` : "Make private"}
					</Button>
					{isPrivate ? null : (
						<Text as="p" role="label" tone="secondary" className="m-0">
							Other members can no longer open it. People you invited keep their
							access.
						</Text>
					)}
				</div>
			) : null}
			{setVisibility.isError ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{errorText(setVisibility.error, "Couldn't change who can open it.")}
				</Text>
			) : null}
			{stagedRole ? (
				<NamedLinkForm
					role={stagedRole}
					roleOptions={roleOptions}
					linkName={linkName}
					createLink={createLink}
					setLinkName={setLinkName}
					setStagedRole={setStagedRole}
				/>
			) : data && canManage ? (
				<div>
					<Button
						size="sm"
						variant="ghost"
						disabled={busy}
						data-add-named-link
						onClick={() => {
							createLink.reset();
							setFreshUrl(null);
							setStagedRole(newestLink?.role ?? "use");
						}}
					>
						<LinkSimple size={14} /> New named link
					</Button>
				</div>
			) : null}
			<LinkCopyStatus state={linkCopy.state} showCopied />
			{freshUrl ? (
				<div data-fresh-link>
					<FreshLink
						url={freshUrl}
						note="Anyone who opens it and signs in joins at this role. Copy link in the list below makes a fresh address for it later."
						onDismiss={() => setFreshUrl(null)}
					/>
				</div>
			) : null}
			{access === "public" && publicUrl ? (
				<div data-public-url>
					<PermanentUrl url={publicUrl} />
				</div>
			) : null}
			{access === "public" && canManage && activePublic[0] ? (
				<ShareLinkOpens shareId={activePublic[0].id} />
			) : null}
			{access === "public" && activePublic[0] ? (
				<>
					<LinkCeiling share={activePublic[0]} />
					{canLimitLinks && limitRoleOptions(activePublic[0]).length > 1 ? (
						limitingPublic ? (
							<LimitAccessForm
								share={activePublic[0]}
								onDone={() => setLimitingPublic(false)}
							/>
						) : (
							<div>
								<Button
									size="sm"
									variant="secondary"
									onClick={() => setLimitingPublic(true)}
									data-public-limit
								>
									Limit access
								</Button>
							</div>
						)
					) : null}
				</>
			) : null}
			{access === "public" && publicLimits ? (
				<Text
					as="p"
					role="label"
					tone="secondary"
					className="m-0"
					data-guest-limits
				>
					{publicLimits}
				</Text>
			) : null}
			<WorkspaceShareLinkList
				busy={busy}
				roleOptions={roleOptions}
				links={links}
				highlighted={highlighted}
				you={you}
				copyLink={copyLink}
				updateLink={updateLink}
				setEditingLinkId={setEditingLinkId}
				preview={preview}
				editingLinkId={editingLinkId}
			/>
			{copyOwnLink.isError ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{errorText(copyOwnLink.error, "Couldn't get the link. Try again.")}
				</Text>
			) : createLink.isError || publicToggle.isError ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{errorText(
						createLink.error ?? publicToggle.error,
						"Couldn't change the link.",
					)}
				</Text>
			) : copyLink.isError ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{errorText(copyLink.error, "Couldn't get the link. Try again.")}
				</Text>
			) : null}
		</section>
	);
}
