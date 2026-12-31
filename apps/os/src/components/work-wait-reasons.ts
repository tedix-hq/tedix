import type { WorkMapSignal } from "@tedix/api-contract/schemas/work-map";
import type { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import type * as z from "zod";
import { plainWorkText, workDate } from "@/lib/work-detail";
import { workStatusDetail } from "@/lib/work-display";
import { isLocalSession } from "@/lib/local-inference";
import { germanCopy } from "@/shared/os-copy-de";

type Readiness = z.infer<typeof WorkItemReadinessSchema>;

export type QueuedCheck = Pick<
	Readiness,
	"state" | "ready" | "reasons" | "attemptLimitReached" | "runLimit"
>;

const NOT_READY_REASONS: Record<
	Exclude<Readiness["state"], "ready">,
	[string, string]
> = {
	landed_verifying: [
		"Delivered and being checked.",
		"Das Ergebnis liegt vor und wird geprüft.",
	],
	not_accepted: [
		"Nobody has accepted it yet.",
		"Noch niemand hat die Aufgabe angenommen.",
	],
	purpose_blocked: [
		"It needs a current goal before it can start.",
		"Die Aufgabe braucht ein aktuelles Ziel, bevor sie beginnen kann.",
	],
	dependencies_blocked: [
		"Waiting for another task to finish.",
		"Eine andere Aufgabe muss zuerst abgeschlossen werden.",
	],
	capability_blocked: [
		"Waiting for an agent with the access it needs.",
		"Die Aufgabe wartet auf einen Agenten mit den nötigen Zugriffsrechten.",
	],
	approval_blocked: ["Waiting for approval.", "Die Freigabe steht noch aus."],
	budget_blocked: [
		"Its budget does not allow another run.",
		"Das Budget reicht für keinen weiteren Lauf.",
	],
	resource_blocked: [
		"Waiting for something another task is using.",
		"Eine andere Aufgabe nutzt noch eine benötigte Ressource.",
	],
	task_contract_blocked: [
		"Its task details need a fix before it can start.",
		"Vor dem Start müssen die Angaben zur Aufgabe korrigiert werden.",
	],
	evaluation_required: [
		"On hold until someone decides what happens next.",
		"Die Aufgabe pausiert, bis jemand entscheidet, wie es weitergeht.",
	],
	already_running: [
		"An agent is already working on it.",
		"Ein Agent arbeitet bereits an dieser Aufgabe.",
	],
	not_before: [
		"Paused, and no reason was given.",
		"Die Aufgabe wurde ohne Begründung pausiert.",
	],
	terminal: ["It is already closed.", "Die Aufgabe ist bereits abgeschlossen."],
};

const failedTooOften = () =>
	germanCopy(
		"It failed too often, so someone must decide whether to try again.",
		"Nach mehreren Fehlschlägen muss jemand entscheiden, ob es einen weiteren Versuch geben soll.",
	);
const BRIEF_LENGTH = 160;

/**
 * A blocker someone wrote, cut to whole sentences that fit a row. Ids, exact
 * times and commands go; the task itself shows the full text.
 */
function brief(text: string): string {
	const plain = plainWorkText(text)
		.replace(/\s*\([^()]*\b(?=[a-f]*\d)[0-9a-f]{8}\b[^()]*\)/g, "")
		.replace(/\b20\d\d-\d\d-\d\dT[\d:.]+Z/g, (date) => workDate(date))
		.replace(/\b[0-9a-f]{40}\b/g, "a commit")
		.replace(/\s+/g, " ")
		.trim();
	let kept = "";
	for (const { segment } of new Intl.Segmenter("en", {
		granularity: "sentence",
	}).segment(plain)) {
		if (/\btedix work\b/.test(segment)) continue;
		const next = kept + segment;
		if (next.trimEnd().length > BRIEF_LENGTH) {
			kept ||= `${segment.slice(0, BRIEF_LENGTH).replace(/\s+\S*$/, "")}…`;
			break;
		}
		kept = next;
	}
	return kept.trim().replace(/([^.!?…])$/, "$1.");
}

export function scheduledStart(detail: string) {
	return (
		/^Waits for its start date, (\S+?)\.(?:\s|$)/.exec(detail)?.[1] ??
		/^Its (?:Check|Fix) is scheduled to start at (\S+)\.$/.exec(detail)?.[1]
	);
}

/** What a wait recorded by a run, a Check or the runner is for. */
function waitReason(detail: string): string | null {
	const match = (pattern: RegExp) => pattern.exec(detail);

	const start = scheduledStart(detail);
	if (start) {
		const step = /^Its (Check|Fix) is scheduled/.exec(detail)?.[1];
		const date = workDate(start);
		return germanCopy(
			`${step ? `Its ${step} is scheduled` : "Scheduled"} to start ${date}.`,
			`${step === "Check" ? "Die Prüfung" : step === "Fix" ? "Die Korrektur" : "Die Aufgabe"} beginnt am ${date}.`,
		);
	}
	const recheck = match(
		/^Waiting until (\S+?)\. The Check runs again by itself then: (.+)$/s,
	);
	if (recheck) {
		const when = `${workDate(recheck[1]!)}: ${brief(recheck[2]!)}`;
		return germanCopy(
			`The check runs again on ${when}`,
			`Erneute Prüfung am ${when}`,
		);
	}
	const retry = match(/^Waiting until (\S+?)\.(?:\s+(.+))?$/s);
	if (retry) {
		const when = `${workDate(retry[1]!)}${retry[2] ? `: ${brief(retry[2])}` : "."}`;
		return germanCopy(
			`Will be tried again on ${when}`,
			`Nächster Versuch am ${when}`,
		);
	}
	const failed = match(/^Failed (\d+) times.*?Recheck at (\S+?);/s);
	if (failed) {
		const date = workDate(failed[2]!, true);
		return germanCopy(
			`It failed ${failed[1]} times in a row. It will be tried again on ${date}.`,
			`${failed[1]} Versuche in Folge sind fehlgeschlagen. Nächster Versuch am ${date}.`,
		);
	}
	if (detail.startsWith("Lane retry backoff"))
		return germanCopy(
			"The last run failed, so it will be tried again soon.",
			"Der letzte Lauf ist fehlgeschlagen. Ein neuer Versuch folgt in Kürze.",
		);

	const access = match(
		/^(?:Reassignment is waiting on [^:]*: )?(?:Waiting for an executor with |Missing capability )(.+?)(?: \(runner wrote:.*|\. No verification delegate.*|\. To withdraw it.*)?$/s,
	);
	if (access)
		return (
			germanCopy(
				"Waiting for an agent with this access: ",
				"Die Aufgabe wartet auf einen Agenten mit diesem Zugriff: ",
			) + brief(access[1]!.replace(/[:_]/g, " "))
		);
	const other = match(
		/^Waiting for Work \S+ \((.+?)\)(?:\. No verification delegate.*)?$/s,
	);
	if (other)
		return germanCopy(
			`Waiting for “${other[1]}” to finish.`,
			`Die Aufgabe „${other[1]}“ muss zuerst abgeschlossen werden.`,
		);
	if (detail.startsWith("Waiting for approval "))
		return germanCopy(...NOT_READY_REASONS.approval_blocked);
	if (detail.startsWith("Waiting for review of approval "))
		return germanCopy(
			"Its approval can no longer be used, so someone must decide what happens next.",
			"Die Freigabe ist nicht mehr gültig. Jemand muss entscheiden, wie es weitergeht.",
		);
	const release = match(/^Waiting for an? (.+) release containing /);
	if (release)
		return germanCopy(
			`Waiting for the next ${release[1]} release.`,
			`Die Aufgabe wartet auf die nächste Version von ${release[1]}.`,
		);
	const deploy = match(/^Waiting for Ship to report \S+ live(?: on (.+))?$/);
	if (deploy)
		return germanCopy(
			`Waiting for its change to go live${deploy[1] ? ` on ${deploy[1]}` : ""}.`,
			`Die Aufgabe wartet darauf, dass die Änderung${deploy[1] ? ` auf ${deploy[1]}` : ""} live geht.`,
		);
	if (detail.startsWith("Waiting for completion review"))
		return germanCopy(
			"An agent says it is done, and someone must confirm it.",
			"Ein Agent hat die Aufgabe als erledigt gemeldet. Die Bestätigung steht noch aus.",
		);

	const question = match(
		/^(?:Waiting for the (.+?)'s answer(?: \([^)]*\))?|No accountable person can answer this owner-only question yet|No verification delegate or steward is configured for this question|Waiting for triage to identify who can answer this question): (.+)$/s,
	);
	if (question) {
		const owner = /^(?:accountable person|owner)$/.test(question[1] ?? "");
		return (
			germanCopy(
				`Waiting for ${owner ? "its owner" : "someone"} to answer: `,
				owner
					? "Die Antwort der zuständigen Person steht noch aus: "
					: "Eine Antwort steht noch aus: ",
			) + brief(question[2]!)
		);
	}
	const runQuestion = match(
		/^Waiting for an answer to the run's question: "(.+)"\. This ended run /s,
	);
	if (runQuestion)
		return (
			germanCopy(
				"Waiting for someone to answer: ",
				"Eine Antwort steht noch aus: ",
			) + brief(runQuestion[1]!)
		);
	if (
		/^(?:Waiting (?:on|for) [^.]*\banswer\b|Reassignment is waiting on )/.test(
			detail,
		)
	)
		return germanCopy(
			"Waiting for someone to answer a question.",
			"Eine Frage ist noch offen.",
		);

	const missing = match(
		/^(?:Waiting for (?:.*?\((?:asked .*?|nobody is set up to be asked)\)+|[^:]*): )?(?:The independent Check could not judge: )?(.+)$/s,
	);
	if (missing && missing[1] !== detail)
		return (
			germanCopy("Waiting for this first: ", "Das fehlt noch: ") +
			brief(missing[1]!)
		);
	const paused = match(/^Waiting(?: after two deferrals)?\. (.+)$/s);
	if (paused)
		return (
			germanCopy("Paused: ", "Pausiert: ") +
			brief(
				paused[1]!.replace(
					/\.? Update the Work when the blocker clears\.$/,
					"",
				),
			)
		);
	return null;
}

/**
 * Readiness reasons are written for runners, with ids, commands and exact
 * times. This names the same blocker in a sentence or two for a person. Text
 * it does not know is shortened, never replaced with a guess.
 */
export function notReadyReason(
	check: QueuedCheck,
	blocked: WorkMapSignal | undefined,
): string {
	if (check.state === "ready")
		return germanCopy("Ready to start.", "Startbereit.");
	const detail = check.reasons[0]?.detail ?? "";
	if (check.attemptLimitReached) return failedTooOften();
	if (check.runLimit)
		return germanCopy(
			"It used all its runs, so its owner must allow another.",
			"Alle Läufe sind aufgebraucht. Die zuständige Person muss einen weiteren Lauf erlauben.",
		);
	if (
		isLocalSession() &&
		detail.includes("Choose a runner to start the task again.")
	)
		return workStatusDetail(detail);
	switch (check.state) {
		case "landed_verifying":
		case "evaluation_required": {
			const wait = /^(?:Landed, verifying|Handed in)\. Check \S+: (.+)$/s.exec(
				detail,
			)?.[1];
			if (wait) {
				const text = wait.replace(/\.$/, "");
				return (
					germanCopy(
						"Delivered, but not checked yet. ",
						"Das Ergebnis liegt vor, wurde aber noch nicht geprüft. ",
					) + (waitReason(text) ?? brief(text))
				);
			}
			if (detail.startsWith("Landed, verifying. Waiting "))
				return germanCopy(
					"Delivered and waiting to be checked.",
					"Das Ergebnis liegt zur Prüfung bereit.",
				);
			if (check.state === "landed_verifying") break;
			if (/\brethink failed\b/.test(detail))
				return germanCopy(
					"Its check failed again, so its owner must decide what happens next.",
					"Die Prüfung ist erneut fehlgeschlagen. Die zuständige Person muss entscheiden, wie es weitergeht.",
				);
			if (detail.startsWith("Handed in. "))
				return / for approval by /.test(detail)
					? germanCopy(
							"Finished and waiting for approval.",
							"Die Aufgabe ist erledigt und wartet auf Freigabe.",
						)
					: germanCopy(
							"Finished and waiting to be checked.",
							"Die Aufgabe ist erledigt und wartet auf Prüfung.",
						);
			if (detail.startsWith("Runners do not start it again: "))
				return germanCopy(
					"An agent finished it, and its owner must review the result.",
					"Ein Agent hat die Aufgabe erledigt. Die zuständige Person muss das Ergebnis prüfen.",
				);
			if (/\btask failure limit\b/.test(detail)) return failedTooOften();
			if (!detail || /^(?:A dispatch plan holds|Eligibility )/.test(detail))
				break;
			return (
				waitReason(detail) ??
				germanCopy("On hold: ", "Zurückgestellt: ") + brief(detail)
			);
		}
		case "not_before":
			if (detail)
				return (
					waitReason(detail) ??
					germanCopy("Paused: ", "Pausiert: ") + brief(detail)
				);
			break;
		case "capability_blocked":
			return (
				waitReason(detail) ??
				germanCopy(...NOT_READY_REASONS.capability_blocked)
			);
		case "dependencies_blocked":
			if (blocked) return blocked.reason;
			if (detail === "Waiting for its children")
				return germanCopy(
					"Waiting for its smaller tasks to finish.",
					"Die Teilaufgaben müssen zuerst abgeschlossen werden.",
				);
			break;
		case "approval_blocked": {
			if (/^This \S+-risk Work needs a second approval/.test(detail))
				return germanCopy(
					"It needs a second approval, from another organization owner or admin.",
					"Die Aufgabe braucht eine zweite Freigabe von einer anderen Person mit Inhaber- oder Adminrechten in der Organisation.",
				);
			const approval = /^Missing approval (.+)$/s.exec(detail)?.[1];
			const risk = approval && /^risk:(.+)$/.exec(approval)?.[1];
			if (risk) {
				const levels: Record<string, string> = {
					low: "niedrig",
					medium: "mittel",
					high: "hoch",
					critical: "kritisch",
				};
				return germanCopy(
					`Waiting for someone to approve this ${risk}-risk task.`,
					`Die Freigabe steht noch aus (Risikostufe: ${levels[risk] ?? risk}).`,
				);
			}
			if (approval)
				return (
					germanCopy(
						"Waiting for this approval: ",
						"Diese Freigabe steht noch aus: ",
					) + brief(approval.replace(/[:_]/g, " "))
				);
			break;
		}
		case "budget_blocked":
			if (
				/^The .+ credit budget is used up; raise its limit to continue$/.test(
					detail,
				)
			)
				return germanCopy(
					brief(detail),
					"Das Guthaben ist aufgebraucht. Erhöhe das Budget, damit die Aufgabe fortgesetzt werden kann.",
				);
			if (/^(?:Waiting\. |The .+ budget is used up)/.test(detail))
				return waitReason(detail) ?? brief(detail);
			break;
	}
	return germanCopy(...NOT_READY_REASONS[check.state]);
}

/**
 * The recorded reason of held Work, or null when only the hold is known. The
 * Work map says its owner paused it for every hold, including finished Work
 * that waits for its check.
 */
export function holdReason(check: QueuedCheck): string | null {
	const known =
		check.state === "landed_verifying" ||
		(check.state === "not_before" &&
			!!scheduledStart(check.reasons[0]?.detail ?? "")) ||
		(check.state === "evaluation_required" &&
			!check.reasons[0]?.detail.startsWith("A dispatch plan holds"));
	return known ? notReadyReason(check, undefined) : null;
}

/** A hold can quote a whole note from an agent or a Check. */
export function heldSummary(note: string): string {
	const finding =
		/^Check round \d+ failed.*?New findings:\s*- \w+: ([^\n]+)/s.exec(
			note,
		)?.[1];
	if (finding)
		return (
			germanCopy(
				"A check found a problem: ",
				"Bei der Prüfung wurde ein Problem festgestellt: ",
			) + brief(finding)
		);
	if (/^Check round \d+ failed/.test(note))
		return germanCopy(
			"Its last check failed, and the problems it found are still open.",
			"Die letzte Prüfung ist fehlgeschlagen. Die festgestellten Probleme sind noch offen.",
		);
	return waitReason(note) ?? brief(note);
}
