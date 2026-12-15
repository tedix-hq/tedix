import {
	DotsThree,
	Globe,
	LinkSimple,
	Lock,
	PencilSimple,
	Prohibit,
	UsersThree,
} from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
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
import { relativeTime } from "@/lib/time";
import {
	type AccessChoice,
	OWN_LINK,
	ROLE_VERB,
} from "./workspace-access-types";
import {
	LinkSettingsForm,
	RoleSelect,
	ROW_CLASS,
	SectionHeading,
} from "./workspace-share-rows";
import { errorText, personLabel, ROLE_LABEL } from "./workspace-share-text";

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
}: ReturnType<typeof useWorkspaceAccess>["linkSection"]) {
	return (
		<section
			className="grid gap-2 border-kumo-line border-t pt-4"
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
						className="min-w-0 flex-1"
						disabled={busy || !data || !canManage}
					>
						<SelectValue>{accessLabel[access]}</SelectValue>
					</SelectTrigger>
					<SelectContent>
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
					className="m-0"
					data-organization-access
				>
					Everyone in {organization} can build here without a link. Links and
					invites are for people outside {organization}.
				</Text>
			) : null}
			{stagedRole ? (
				<Surface
					render={<form />}
					className="grid gap-2 p-3"
					data-new-link
					onSubmit={(event) => {
						event.preventDefault();
						createLink.mutate({ role: stagedRole, label: linkName });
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
								value={stagedRole}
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
			{links.length > 0 ? (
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
			) : null}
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
