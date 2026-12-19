import { ProposalDiff } from "@/components/canvas-proposal-diff";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import type { AppDraftFileChange } from "@/lib/app-runtime-drafts";

const CHANGE_LABEL: Record<AppDraftFileChange["kind"], string> = {
	added: "New file",
	changed: "Changed",
	removed: "Removed",
};

const CHANGE_VARIANT: Record<
	AppDraftFileChange["kind"],
	"success" | "secondary" | "error"
> = {
	added: "success",
	changed: "secondary",
	removed: "error",
};

export function AppDraftChanges({
	title,
	changes,
	missingBase,
	baseRevision,
}: {
	title: string;
	changes: AppDraftFileChange[] | null;
	missingBase: boolean;
	baseRevision: number;
}) {
	if (!changes) {
		return missingBase ? (
			<Text as="p" role="label" tone="secondary" className="m-0">
				The original version is unavailable for comparison.
			</Text>
		) : (
			<LoadingArea className="h-16" label="Loading what this changes" />
		);
	}
	if (changes.length === 0) {
		return (
			<Text as="p" role="label" tone="secondary" className="m-0">
				This change matches version {baseRevision}.
			</Text>
		);
	}
	return (
		<Collapsible className="type-tedix-control">
			<CollapsibleDefaultTrigger className="group/disclosure">
				{`See what changed · ${changes.length} ${changes.length === 1 ? "file" : "files"}`}
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent keepMounted>
				<div className="grid min-w-0 gap-2 pt-2" aria-label={`${title} files`}>
					{changes.map((change) => (
						<div
							key={change.path}
							className="grid min-w-0 gap-1"
							data-app-draft-file={change.path}
						>
							<div className="flex min-w-0 flex-wrap items-center gap-2">
								<code className="truncate type-tedix-label" title={change.path}>
									{change.path}
								</code>
								<Badge variant={CHANGE_VARIANT[change.kind]}>
									{CHANGE_LABEL[change.kind]}
								</Badge>
							</div>
							<ProposalDiff
								baseText={change.before}
								previewTextValue={change.after}
								baseMoved={false}
							/>
						</div>
					))}
				</div>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
