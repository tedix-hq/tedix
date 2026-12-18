import { Plugs } from "@phosphor-icons/react";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { PersonRow } from "./workspace-share-rows";
import {
	type ConnectedSource,
	connectedSourceDetail,
} from "./workspace-share-text";

/**
 * The connected data this workspace's files and apps draw on, shown before
 * anyone is invited so the person sharing knows what comes with it.
 */
export function ConnectedData(props: { sources: readonly ConnectedSource[] }) {
	if (props.sources.length === 0) return null;
	return (
		<Collapsible
			className="grid gap-1 border-kumo-line border-t pt-4"
			aria-label="Connected data in this workspace"
			data-connected-data
		>
			<CollapsibleDefaultTrigger>
				Connected data in this workspace
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<Text role="label" tone="secondary" className="m-0">
					People in your organization can open files made from a shared account
					while it stays connected. Files made from a personal account only open
					for that person.
				</Text>
				<ul className="m-0 grid list-none p-0">
					{props.sources.map((source) => (
						<PersonRow
							key={source.id}
							name={source.name ?? "A source no longer in this workspace"}
							detail={connectedSourceDetail(source)}
							icon={<Plugs size={12} />}
							trailing={null}
						/>
					))}
				</ul>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
