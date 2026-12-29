import { useContext, useState } from "react";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { isWorkspaceAccessDenied } from "@/lib/workspace-verification";

type Read = { isSuccess: boolean; isError: boolean; error: unknown };

/** What the last answer of a read says about this person's access. */
export const readAnswer = (read: Read) =>
	read.isSuccess
		? "allowed"
		: read.isError && !isWorkspaceAccessDenied(read.error)
			? "failing"
			: "none";

/**
 * Which reads are failing for the moment although their last real answer
 * allowed this person in: a server error or a lost connection, not a refusal.
 *
 * An open file stays on screen through those. Work c0da54f0 (e44e3d35a6)
 * suspended it on purpose; 72aeb9a2 decided otherwise, because taking an
 * editor away loses what the person types next. Nobody sees more than what is
 * already on their screen, and the server checks every read and save itself.
 * A refusal ends it, also when later tries fail again, and so does another
 * person, workspace or app (`scope`).
 */
export function usePassingFailures(
	scope: string,
	reads: readonly { id: string; answer: ReturnType<typeof readAnswer> }[],
): ReadonlySet<string> {
	const subject = useContext(OsIdentityContext)?.subject ?? "";
	const owner = `${subject}:${scope}`;
	const [known, setKnown] = useState({ owner, allowed: [] as string[] });
	const before = known.owner === owner ? known.allowed : [];
	const allowed = reads
		.filter(
			({ id, answer }) =>
				answer === "allowed" || (answer === "failing" && before.includes(id)),
		)
		.map(({ id }) => id);
	if (known.owner !== owner || allowed.join() !== known.allowed.join())
		setKnown({ owner, allowed });
	return new Set(
		reads
			.filter(({ id, answer }) => answer === "failing" && allowed.includes(id))
			.map(({ id }) => id),
	);
}
