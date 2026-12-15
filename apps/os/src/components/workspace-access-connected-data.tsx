import { Plugs } from "@phosphor-icons/react";
import { Text } from "@/components/kumo/text";
import { PersonRow, SectionHeading } from "./workspace-share-rows";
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
		<section
			className="grid gap-1 border-kumo-line border-t pt-4"
			aria-label="Connected data in this workspace"
			data-connected-data
		>
			<SectionHeading
				learnMore={{
					label: "About connected data",
					text: "Tedix checks this each time someone opens a file. A file made from a shared organization account opens for people in your organization while that account stays connected. A file made from one person's own account opens for that person only.",
				}}
			>
				Connected data in this workspace
			</SectionHeading>
			<Text role="label" tone="secondary" className="m-0">
				Files and apps here draw on these. People in your organization you
				invite can see files made from a shared organization account. Files made
				from one person's own account open for that person only.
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
		</section>
	);
}
