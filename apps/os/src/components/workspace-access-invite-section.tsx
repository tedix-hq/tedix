import { inviteSourceWarnings } from "@/hooks/workspace-access-state";
import type { useWorkspaceAccess } from "@/hooks/use-workspace-access";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { FreshLink } from "@/components/share-link-form";
import { InvitePeopleField } from "@/components/workspace-invite-people";
import { formatNameList } from "@/lib/format";
import { RoleSelect, SectionHeading } from "./workspace-share-rows";
import { personLabel, workspaceAddress } from "./workspace-share-text";

export function InviteSection({
	workspaceId,
	origin,
	submitInvite,
	email,
	setEmail,
	picked,
	setPicked,
	suggestions,
	invite,
	pasteEmails,
	inviteRole,
	roleOptions,
	setInviteRole,
	inherited,
	inviteEmails,
	sources,
	busy,
	invited,
}: ReturnType<typeof useWorkspaceAccess>["inviteSection"]) {
	const added = invited?.added ?? [];
	const addedNames = formatNameList(added.map(personLabel));
	const addedTedis = added.filter(
		(person) => person.principalKind === "tedi",
	).length;

	return (
		<form className="grid gap-2" onSubmit={submitInvite}>
			<SectionHeading
				learnMore={{
					label: "About invites",
					text: "They sign in with their own Tedix account and use their own AI model and connected accounts, never yours. Tedix tells them in the browser if they turned notifications on, and the workspace shows as new under their Shared with you list. No email is sent, so you may still want to send them the link.",
				}}
			>
				Invite to this workspace
			</SectionHeading>
			<Text role="label" tone="secondary" className="m-0">
				Guests use their own Tedix account. This invite gives them access to
				this workspace only.
			</Text>
			<div className="flex flex-col gap-2 sm:flex-row">
				<InvitePeopleField
					text={email}
					onTextChange={setEmail}
					picked={picked}
					onPickedChange={setPicked}
					people={suggestions.people}
					autoHighlight={suggestions.autoHighlight}
					disabled={invite.isPending}
					onPaste={pasteEmails}
				/>
				{inherited.length === 0 || inviteEmails.length > 0 ? (
					<div className="flex gap-2">
						<RoleSelect
							ariaLabel="Role for the invited person"
							value={inviteRole}
							options={roleOptions}
							onChange={setInviteRole}
						/>
						<Button
							type="submit"
							className="max-sm:flex-1 max-sm:justify-center"
							loading={invite.isPending}
							disabled={inviteEmails.length === 0 || busy}
						>
							{inviteEmails.length > 1
								? `Invite ${inviteEmails.length} people`
								: "Invite"}
						</Button>
					</div>
				) : null}
			</div>
			<div className="grid gap-2" aria-live="polite">
				{inviteSourceWarnings(picked, inviteEmails, sources).map((warning) => (
					<Text key={warning} role="label" className="m-0 wrap-anywhere">
						{warning}
					</Text>
				))}
				{inherited.length > 0 ? (
					<Text role="label" className="m-0 wrap-anywhere">
						{formatNameList(inherited.map(personLabel))} already{" "}
						{inherited.length === 1 ? "has" : "have"} <strong>Can build</strong>{" "}
						through organization membership. An invitation can’t reduce that
						access.
						{inviteEmails.length > 0
							? " Only the other recipients will be invited."
							: null}
					</Text>
				) : null}
				{suggestions.noMatch ? (
					<Text
						role="label"
						tone="secondary"
						className="m-0"
						data-invite-no-match
					>
						No one in your organization matches. Type their full email address
						instead.
					</Text>
				) : null}
				{invited?.failed.length ? (
					<ul className="m-0 grid list-none gap-1 p-0" data-invite-failures>
						{invited.failed.map((failure) => (
							<Text
								as="li"
								key={failure.email}
								role="label"
								tone="error"
								className="m-0"
							>
								{failure.message}
							</Text>
						))}
					</ul>
				) : null}
				{added.length === 0 ? null : addedTedis === added.length ? (
					// A tedi gets no notice and opens no link: it has access now.
					<Text
						role="label"
						tone="secondary"
						className="m-0"
						data-invited-tedis
					>
						{`Added ${addedNames}. ${addedTedis === 1 ? "It has" : "They have"} access to this workspace now.`}
					</Text>
				) : (
					<div data-invited-link>
						<FreshLink
							title={`Added ${addedNames}. Copy the workspace link to send to your guests.`}
							url={workspaceAddress(origin, workspaceId)}
						/>
					</div>
				)}
			</div>
		</form>
	);
}
