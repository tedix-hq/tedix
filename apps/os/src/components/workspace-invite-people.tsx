import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { OsInviteSuggestion } from "@tedix/api-contract/schemas/os-collaborators";
import { type ClipboardEventHandler, useEffect, useState } from "react";
import { Combobox } from "@/components/kumo/combobox";
import { Text } from "@/components/kumo/text";
import { inviteSuggestionsQueryOptions } from "@/lib/query-options/workspaces";

const SEARCH_DELAY_MS = 200;
const MIN_SEARCH_LENGTH = 2;
/** Longer text is a pasted list, not a name. */
const MAX_SEARCH_LENGTH = 100;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** What is being typed now: the text after the last comma, semicolon or line break. */
export function inviteSearchTerm(text: string): string {
	return (text.split(/[,;\n]/).at(-1) ?? "").trim();
}

/** The field's text once the name being typed has become a chip. */
export function withoutInviteSearchTerm(text: string): string {
	const cut = Math.max(
		text.lastIndexOf(","),
		text.lastIndexOf(";"),
		text.lastIndexOf("\n"),
	);
	return cut < 0 ? "" : `${text.slice(0, cut + 1)} `;
}

function suggestionLabel(person: OsInviteSuggestion): string {
	return person.name ?? person.email;
}

/**
 * People in your organization who match what is being typed. `skip` holds the
 * ids of people already chosen or already in the workspace.
 */
export function useInviteSuggestions(text: string, skip: ReadonlySet<string>) {
	const typed = inviteSearchTerm(text);
	const [term, setTerm] = useState("");
	useEffect(() => {
		const timer = setTimeout(() => setTerm(typed), SEARCH_DELAY_MS);
		return () => clearTimeout(timer);
	}, [typed]);
	const searchable = (value: string) =>
		value.length >= MIN_SEARCH_LENGTH && value.length <= MAX_SEARCH_LENGTH;
	const searching = searchable(term) && searchable(typed);
	const query = useQuery({
		...inviteSuggestionsQueryOptions(term),
		enabled: searching,
		placeholderData: keepPreviousData,
		staleTime: 30_000,
		retry: false,
	});
	const people = searching
		? (query.data?.people ?? []).filter((person) => !skip.has(person.userId))
		: [];
	return {
		people,
		/** Nobody matched a name; an address is needed instead. */
		noMatch:
			searching &&
			term === typed &&
			query.isSuccess &&
			!query.isPlaceholderData &&
			query.data.people.length === 0 &&
			!typed.includes("@"),
		/** A full address is sent as typed unless a row is chosen on purpose;
		 * a name has nowhere else to go, so its first match is ready. */
		autoHighlight: EMAIL_SHAPE.test(typed)
			? (false as const)
			: ("always" as const),
	};
}

/** How a person reads in the field and the list; a tedi says so. */
export function inviteLabel(person: OsInviteSuggestion): string {
	const label = suggestionLabel(person);
	return person.principalKind === "tedi"
		? `${person.name ?? "Tedi"} · Tedi`
		: label;
}

/** The suggestion rows and the chosen people, inside one Kumo combobox. */
export function InvitePeopleField(props: {
	text: string;
	onTextChange: (text: string) => void;
	picked: readonly OsInviteSuggestion[];
	onPickedChange: (picked: OsInviteSuggestion[]) => void;
	people: readonly OsInviteSuggestion[];
	autoHighlight: boolean | "always";
	disabled?: boolean;
	onPaste?: ClipboardEventHandler<HTMLElement>;
}) {
	// Escape closes the list until the next keystroke.
	const [dismissed, setDismissed] = useState(false);
	const typed = inviteSearchTerm(props.text);
	useEffect(() => {
		setDismissed(false);
	}, [typed]);
	return (
		<Combobox<OsInviteSuggestion, true>
			multiple
			open={!dismissed && props.people.length > 0}
			onOpenChange={(open) => {
				if (!open) setDismissed(true);
			}}
			items={props.people as OsInviteSuggestion[]}
			value={props.picked as OsInviteSuggestion[]}
			onValueChange={(next, details) => {
				// Escape on a closed list would clear every chip; it only closes.
				if (details.reason === "escape-key") return;
				props.onPickedChange(next);
				// The name being typed has become a chip.
				if (next.length > props.picked.length)
					props.onTextChange(withoutInviteSearchTerm(props.text));
			}}
			inputValue={props.text}
			onInputValueChange={(text, details) => {
				// Only typing edits the field; choosing or closing must not clear it.
				if (details.reason === "input-change") props.onTextChange(text);
			}}
			filter={null}
			// Kumo types this as boolean; Base UI also takes "always".
			autoHighlight={props.autoHighlight as boolean}
			disabled={props.disabled}
			itemToStringLabel={inviteLabel}
			isItemEqualToValue={(a, b) => a.userId === b.userId}
		>
			<div data-invite-chips className="min-w-0 flex-1" onPaste={props.onPaste}>
				<Combobox.TriggerMultipleWithInput
					aria-label="Names or email addresses"
					placeholder="Names or emails, separated by commas"
					value={props.picked as OsInviteSuggestion[]}
					renderItem={(person: OsInviteSuggestion) => (
						<Combobox.Chip
							key={person.userId}
							title={person.email || undefined}
							removeLabel={`Remove ${inviteLabel(person)}`}
						>
							{inviteLabel(person)}
						</Combobox.Chip>
					)}
				/>
			</div>
			{props.people.length > 0 ? (
				<Combobox.Content>
					<Combobox.List
						aria-label="People in your organization"
						data-invite-suggestions
					>
						{(person: OsInviteSuggestion) => (
							<Combobox.Item key={person.userId} value={person}>
								<Text as="span" role="body" className="block truncate">
									{inviteLabel(person)}
								</Text>
								{person.name ? (
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="block truncate"
									>
										{person.email}
									</Text>
								) : null}
							</Combobox.Item>
						)}
					</Combobox.List>
				</Combobox.Content>
			) : null}
		</Combobox>
	);
}
