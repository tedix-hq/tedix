import { Link } from "@tanstack/react-router";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import type { SkillActions } from "@/components/use-skill-actions";
import type { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";

type SkillRestoreResult = Awaited<ReturnType<typeof osApi.skills.restore>>;

/** A restored skill may name tools that were removed while it was archived. */
export function RestoredSkillMissingTools({
	result,
}: {
	result: SkillRestoreResult | undefined;
}) {
	const missing = [
		...new Set(
			(result?.warnings ?? []).flatMap((warning) => warning.missingTools ?? []),
		),
	];
	if (!result || missing.length === 0) return null;
	return (
		<Alert variant="info" aria-label="Missing tools">
			<AlertDescription>
				{`Restored ${result.entry.title}. These tools no longer exist: ${missing.join(", ")}.`}
			</AlertDescription>
		</Alert>
	);
}

export function SkillActionFeedback({ actions }: { actions: SkillActions }) {
	const {
		askToKeep,
		restore,
		turnBackOn,
		needsTest,
		executable,
		canRun,
		canTurnBackOn,
		openTest,
	} = actions;
	return (
		<>
			{askToKeep.error ? (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(
							askToKeep.error,
							"The owners could not be asked to keep this skill.",
						)}
					</Text>
				</div>
			) : null}
			{askToKeep.data ? (
				<Alert variant="info" aria-label="Request to keep this skill">
					<AlertDescription>
						{askToKeep.data.created
							? "Asked the owners to keep this as a skill."
							: "The owners were already asked to keep this as a skill."}{" "}
						<Link to="/inbox">Open the Inbox</Link>
					</AlertDescription>
				</Alert>
			) : null}
			{restore.error ? (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(restore.error, "The skill could not be restored.")}
					</Text>
				</div>
			) : null}
			<RestoredSkillMissingTools result={restore.data} />
			{turnBackOn.error ? (
				<div role="alert">
					<Text role="label" tone="error">
						{needsTest
							? "This version hasn't passed a test yet. Run a test, then turn it on."
							: errorMessage(
									turnBackOn.error,
									"The skill could not be turned on.",
								)}
					</Text>
					{needsTest && executable && canRun && canTurnBackOn ? (
						<Button variant="outline" onClick={openTest}>
							Run a test first
						</Button>
					) : null}
				</div>
			) : null}
		</>
	);
}
