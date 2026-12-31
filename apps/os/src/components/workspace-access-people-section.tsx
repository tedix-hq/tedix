import { DotsThree, Prohibit, Robot } from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import { UndoNotice } from "@/components/share-change-feedback";
import type { useWorkspaceAccess } from "@/hooks/use-workspace-access";
import {
	EveryoneRow,
	PersonRow,
	RoleSelect,
	SectionHeading,
} from "./workspace-share-rows";
import { personLabel, ROLE_LABEL } from "./workspace-share-text";

export function PeopleSection({
	visibility,
	data,
	you,
	organization,
	highlighted,
	roleOptions,
	busy,
	setRole,
	preview,
	accessNotice,
	undoRemoval,
}: ReturnType<typeof useWorkspaceAccess>["peopleSection"]) {
	const isOwner = Boolean(data?.isOwner);
	const showViewer = visibility === "org" && isOwner;
	return (
		<section className="grid gap-1" aria-label="People with access">
			<SectionHeading>People with access</SectionHeading>
			<ul className="m-0 grid list-none p-0">
				<PersonRow
					name={
						showViewer
							? (you?.displayName ?? "You")
							: (data?.ownerName ?? "Owner")
					}
					you={isOwner && (!showViewer || Boolean(you))}
					trailing={<Badge variant="secondary">Owner</Badge>}
				/>
				{visibility === "org" ? (
					<EveryoneRow organization={organization} />
				) : null}
				{data?.collaborators.map((person) => (
					<PersonRow
						key={person.userId}
						name={personLabel(person)}
						icon={
							person.principalKind === "tedi" ? (
								<Robot size={16} aria-label="Tedi" />
							) : undefined
						}
						you={person.userId === you?.userId}
						highlighted={highlighted.has(person.userId)}
						detail={[
							person.principalKind === "tedi" ? "Tedi" : null,
							person.name && person.email ? person.email : null,
							person.addedBy.length
								? `added by ${person.addedBy.join(", ")}`
								: null,
						]
							.filter(Boolean)
							.join(" · ")}
						data-collaborator={person.userId}
						trailing={
							<>
								{person.canChangeRole ? (
									<RoleSelect
										ariaLabel={`Role for ${personLabel(person)}`}
										value={person.role}
										options={roleOptions}
										disabled={busy}
										onChange={(role) =>
											role !== person.role && setRole.mutate({ person, role })
										}
									/>
								) : (
									<Text as="span" role="label" tone="secondary">
										{ROLE_LABEL[person.role]}
									</Text>
								)}
								{person.canRemove ? (
									<DropdownMenu>
										<DropdownMenuTrigger
											render={
												<Button
													size="icon-sm"
													variant="ghost"
													aria-label={`Options for ${personLabel(person)}`}
													disabled={busy}
												/>
											}
										>
											<DotsThree size={16} weight="bold" />
										</DropdownMenuTrigger>
										<DropdownMenuContent align="end">
											<DropdownMenuItem
												variant="destructive"
												onClick={() =>
													preview.mutate({
														target: { kind: "user", userId: person.userId },
														label: personLabel(person),
														tedi: person.principalKind === "tedi",
													})
												}
											>
												<Prohibit size={14} /> Remove {personLabel(person)}
											</DropdownMenuItem>
										</DropdownMenuContent>
									</DropdownMenu>
								) : null}
							</>
						}
					/>
				))}
			</ul>
			{accessNotice ? (
				<Text
					role="label"
					tone={accessNotice.error ? "error" : "secondary"}
					className="m-0"
					aria-live="polite"
				>
					{accessNotice.text}
				</Text>
			) : null}
			<UndoNotice undo={undoRemoval} />
		</section>
	);
}
