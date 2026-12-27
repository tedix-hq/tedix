import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { useOsFormattingPreferences } from "@/lib/format";
import { HarnessEvalRuns } from "./harness-history-eval-runs";
import { HarnessVersions } from "./harness-history-versions";

/*
 * History of a tedi's harness (its instructions, model and tool setup).
 * Access: the reads need the `mcp:tedis.read` scope and a tedi owned by the
 * caller's organization, so any member can read them. Advancing a version one
 * step is a write (`tedis:update`, admin-tier), so only owners and admins see
 * the Advance action. It never makes a version the live active one.
 */

/** Harness versions and eval runs for one tedi, newest first. */
export function HarnessHistory({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();

	return (
		<PageSection id="harness-history" className="scroll-mt-6">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Setup history</SectionTitle>
					<SectionDescription>
						Each change to this tedi's setup is kept here as a new version and
						tested. Newest first. Owners and admins can move a version one step
						closer to being used.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>

			<HarnessVersions tediId={tediId} />
			<HarnessEvalRuns tediId={tediId} />
		</PageSection>
	);
}
