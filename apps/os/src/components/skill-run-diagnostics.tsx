import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";

/**
 * The recorded error text of a failed run, kept whole behind Technical
 * details while the row shows only its plain reason.
 */
export function SkillRunDiagnostics({ error }: { error: string }) {
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>Technical details</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<pre className="m-0 max-h-48 overflow-auto px-2 pt-1 pb-2 text-kumo-subtle type-tedix-control whitespace-pre-wrap break-words">
					{error}
				</pre>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
