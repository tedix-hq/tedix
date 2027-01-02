import { setTimeout as delay } from "node:timers/promises";
import type { WorkExecutorReference } from "@tedix/api-contract/schemas/work-attempts";
import type {
	GetWorkItemResult,
	ListWorkItemAttemptsResult,
} from "@tedix/api-contract/schemas/work-item-detail";
import type { FolderWorkspace } from "./local-folder-workspace";
import { call } from "./local-rpc";
import {
	ending,
	jobActivityQuestion,
	POLITE_QUESTION,
	QUOTED,
	saidToAgent,
} from "./mac-cancel";
import { withoutAddress, withoutOpeners, worksScreen } from "./mac-commands";
import { joinAnswers } from "./mac-german";
import { withoutAdditiveOpener } from "./mac-turns";
import type { WorkItem } from "./local-task-discovery";
import type { TaskSource } from "./local-task-sources";
import { OsCallError } from "./os-call";

/** What Control Mac says, and the job it is about when there is one to open. */
export type HandoffAnswer = {
	text: string;
	job?: string;
	/** What a stop did, job by job. */
	stops?: StopOutcome;
};

/** An outcome with the number of the question that asked for the stop. */
export type NumberedStops = StopOutcome & {
	asked: number;
	/** Jobs whose refusal, up to `asked`, the person dismissed. */
	dismissed?: string[];
};

export type StopOutcome = {
	/**
	 * Jobs that may still be going, each with its line. Said even if newer words
	 * came first. A shared line says the same for all of them, so it shows once.
	 */
	failed: { job: string; text: string; shared?: true }[];
	/** Jobs that were stopped, or whose stop Tedix took. */
	stopped: string[];
};

/**
 * Whose job it is: the account that handed it over and the organization it was
 * posted to. Both are empty On This Mac.
 */
export type JobOwner = { account: string; organization: string };

const CHANGED =
	"The account or organization changed, so I left that answer out. Ask again.";
/** Once a job may be posted, asking for it again could post a second one. */
const CHANGED_POSTING =
	"The account or organization changed while I was handing the job over, so I left the answer out. Do not ask for the job again. Go back to where you were and ask “What is it doing?”, or look on the Work page there.";
const CHANGED_STOPPING =
	"The account or organization changed, so I left the stop result out. Check the Work page where you asked to stop.";
const UNSURE = "Look on the Work page before you ask again.";
const RETRY = "Tedix may try again.";
const UNCONFIRMED_STOP = "Tedix has not confirmed that yet.";
const ON_HOLD = "Its run ended without finishing. Open it to start it again.";
/** Said only once a read showed a run other than the one the stop was for. */
const NEWER_RUN =
	"There is now a newer run of this job. To stop it, say your stop command again.";

/** Codes that say Tedix took nothing. Any other failure may have posted the job. */
const REFUSED =
	/^(?:BAD_REQUEST|UNAUTHORIZED|FORBIDDEN|NOT_FOUND|CONFLICT|PRECONDITION_FAILED|PAYLOAD_TOO_LARGE|UNPROCESSABLE_CONTENT|TOO_MANY_REQUESTS|4(?!08)\d\d)$/;
/** Why a job may still be going after Tedix was asked to stop it. */
const notStopped = (error: unknown): string => {
	const why = refusal(error);
	return why === undefined ? UNSURE : `Tedix did not do that: ${why}`;
};
const refusal = (error: unknown): string | undefined =>
	error instanceof Error && "code" in error && REFUSED.test(String(error.code))
		? plain(error.message)
		: undefined;

const UUID = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i;

/** Tedix's reason without its error code, and left out if it names internals. */
const plain = (message: string): string => {
	const why = message.replace(/^(?:[A-Z][A-Z_]{3,}: )+/, "");
	return /\b[A-Z]+_[A-Z_]+\b/.test(why) || UUID.test(why)
		? "The request was refused."
		: why;
};

const sameOwner = (one?: JobOwner, other?: JobOwner) =>
	one?.account === other?.account && one?.organization === other?.organization;

const jobIsFor = (job: Pick<HandedJob, "who">, who?: string) =>
	!who || `${job.who.toLowerCase()} `.startsWith(`${who.toLowerCase()} `);

type Handoff = Pick<
	ReturnType<typeof macHandoff>,
	"owner" | "start" | "jobs" | "stop" | "check"
>;

/** What Control Mac says about a request, or an end, of a job. */
export async function answerHandoff(
	handoff: Handoff,
	request: HandoffRequest,
): Promise<HandoffAnswer> {
	const asked = handoff.owner();
	const { posting, ...answer } = await handoffAnswer(handoff, request);
	// Someone else, or another organization, may be here by now.
	if (sameOwner(asked, handoff.owner())) return answer;
	if (request.do === "stop")
		return {
			text: CHANGED_STOPPING,
			...(answer.stops && {
				stops: {
					failed: answer.stops.failed.map(({ job }) => ({
						job,
						text: CHANGED_STOPPING,
						shared: true as const,
					})),
					stopped: answer.stops.stopped,
				},
			}),
		};
	return { text: posting ? CHANGED_POSTING : CHANGED };
}

async function handoffAnswer(
	handoff: Handoff,
	request: HandoffRequest,
): Promise<HandoffAnswer & { posting?: boolean }> {
	if (request.do === "nothing")
		return {
			text: request.who
				? `I did not start a job for ${request.who}. To start one, say what it should work on. To stop one, say “Stop ${request.who}”.`
				: "I did not stop a job. To stop one, say “Stop the job”.",
		};
	if (request.do === "which")
		return {
			text: request.who
				? `Do you mean the job ${request.who} has? Say “Stop ${request.who}” to stop it, or “What is ${request.who} doing?” to hear how it is. For the screen, say what to open or click.`
				: "Do you mean the job? Say “Stop the job” to stop it, or “What is it doing?” to hear how it is. For the screen, say what to open or click.",
		};
	try {
		if (request.do === "start") {
			const started = await handoff.start(request);
			if ("missing" in started) return { text: started.missing };
			const { job } = started;
			const posting = true;
			if (job.state === "refused")
				return { text: `Tedix did not do that: ${job.answer}`, posting };
			if (job.state === "unsure")
				return {
					text: `I don't know whether ${job.who} got the job: ${job.title}\nIn ${job.where}.\n${UNSURE}`,
					posting,
				};
			if (job.state === "stopped" || job.state === "stop_unconfirmed")
				return { ...handoffNews(job), posting };
			return {
				text: `${job.held ?? `${job.who} has the job`}: ${job.title}\nIn ${job.where}.`,
				job: job.id,
				posting,
			};
		}
		const asked = request.who?.toLowerCase();
		const mine = handoff.jobs().filter((job) => jobIsFor(job, request.who));
		const none = request.who ? `${request.who} has no job` : "There is no job";
		if (request.do === "status") {
			if (!mine[0]) return { text: `${none} from here.` };
			const job = await handoff.check(mine[0].id);
			return job ? handoffNews(job) : { text: CHANGED };
		}
		// A name means all of that agent's jobs; "the job" is only the newest that
		// may be going. Never stop an older one because it is unclear whether that
		// one exists or was stopped.
		// A job whose runs failed can still be taken back, but is not "the job"
		// while another one may be going.
		const going = (job: HandedJob) => isOpen(job) || isUncertain(job);
		const open = mine.filter((job) => going(job) || job.state === "failed");
		const stoppable = asked
			? open
			: [open.find(going) ?? open[0]].filter((job) => !!job);
		if (!stoppable.length) return { text: `${none} to stop.` };
		const results = await Promise.allSettled(
			stoppable.map(({ id }) => handoff.stop(id)),
		);
		// Every job that was not stopped is named, whatever happened to the others.
		const left = results.flatMap((result, index) => {
			if (result.status === "fulfilled")
				return result.value ? [result.value] : [];
			return [
				{
					...stoppable[index]!,
					state: "stop_unconfirmed" as const,
					answer: notStopped(result.reason),
				},
			];
		});
		const stops: StopOutcome = {
			failed: left
				.filter(({ state }) => state === "stop_unconfirmed")
				.map((job) => ({ job: job.id, text: handoffNews(job).text })),
			stopped: stoppable
				.filter((_, index) => {
					const result = results[index]!;
					return (
						result.status === "fulfilled" &&
						(!result.value || result.value.stopAsked)
					);
				})
				.map(({ id }) => id),
		};
		if (!left.length) return { text: `Stopping ${stoppable[0]!.who}.`, stops };
		const said = left.map(handoffNews);
		return {
			...(said.length === 1
				? said[0]!
				: { text: joinAnswers(said.map(({ text }) => text)) }),
			stops,
		};
	} catch (error) {
		return {
			text:
				error instanceof OsCallError
					? `Tedix did not do that: ${plain(error.message)}`
					: "Tedix did not answer. Try again.",
		};
	}
}

const NEWS: Record<HandedJob["state"], string> = {
	waiting: "has not started yet",
	running: "is working on it",
	retrying: "had a failed run",
	needs_you: "needs an answer from you",
	done: "is done",
	failed: "could not finish",
	stopped: "was stopped",
	stop_unconfirmed: "may not have been stopped",
	unsure: "may or may not have the job",
	refused: "did not get the job",
};

/** "Codex is done: Fix the title. The title is fixed." */
export const handoffNews = ({
	id,
	who,
	title,
	state,
	held,
	answer,
	paused,
	stopAsked,
	onHold,
}: HandedJob): HandoffAnswer => ({
	text: [
		`${who} ${stopAsked ? "was asked to stop" : paused && state === "running" ? "is paused" : onHold && state === "waiting" ? "is on hold" : NEWS[state]}: ${title}`,
		state === "waiting" && held,
		stopAsked ? UNCONFIRMED_STOP : answer?.slice(0, 300),
	]
		.filter(Boolean)
		.join("\n"),
	// There is nothing to open for a job Tedix did not confirm.
	...(state !== "unsure" &&
		state !== "stop_unconfirmed" &&
		state !== "refused" && { job: id }),
});

/** The folder whose tasks run on this Mac now, and who can do them. */
export type OpenFolder = {
	name: string;
	target: FolderWorkspace;
	sources: readonly Pick<TaskSource, "executor" | "label">[];
};

/** Where a job is posted, and who does it there. */
export type JobPlace = {
	/** As said to the person: "project Website". */
	where: string;
	agent: { label: string; reference: WorkExecutorReference };
	filing: { projectId: string } | { workspaceId: string };
	/** The job without the words that only name the place. */
	job: string;
	call: <T>(path: string, input: object) => Promise<T>;
	/** Shows the job in Tedix. */
	show: (id: string) => void;
	/** A place on the network is asked less often. */
	pollMs?: number;
};

export type HandedJob = {
	id: string;
	title: string;
	/** Who does it, for example "Codex". */
	who: string;
	where: string;
	state:
		| "waiting"
		| "running"
		/** A run failed and the task is open for another one. */
		| "retrying"
		| "needs_you"
		| "done"
		| "failed"
		| "stopped"
		| "stop_unconfirmed"
		/** Posting did not say whether Tedix has the job, or is still going on. */
		| "unsure"
		/** Tedix did not take the job. */
		| "refused";
	/** Why nobody starts it yet. */
	held?: string;
	/** What the agent answered, once the job has ended. */
	answer?: string;
	/** The run that is still going is on hold. */
	paused?: boolean;
	/** Tedix took a stop for the run that is still going. */
	stopAsked?: boolean;
	/** The last run expired and Tedix holds the task, so it will not start. */
	onHold?: boolean;
};

const POLL_MS = 3_000;
const DAY_MS = 24 * 60 * 60_000;
const TITLE_LIMIT = 200;
const ENDED = ["failed", "expired", "finished", "cancelled"];
const DONE = ["succeeded", "landed_unverified"];
const isOpen = ({ state }: HandedJob) =>
	state === "waiting" ||
	state === "running" ||
	state === "retrying" ||
	state === "needs_you";
const isUncertain = ({ state }: HandedJob) =>
	state === "unsure" || state === "stop_unconfirmed";

const shortLabel = (label: string) => label.replace(/ on this Mac$/, "");

function findAgent(folder: OpenFolder, who: string) {
	// A local model alone cannot open the folder's files.
	const agents = folder.sources
		.filter(({ executor }) => executor !== "local-model")
		.map(({ executor, label }) => ({ executor, label: shortLabel(label) }));
	const asked = shortLabel(who.trim()).toLowerCase();
	return {
		names: agents.map(({ label }) => label),
		agent:
			asked &&
			agents.find(
				({ executor, label }) =>
					executor === asked ||
					label.toLowerCase() === asked ||
					label.toLowerCase().startsWith(`${asked} `),
			),
	};
}

export type StartRequest = {
	do: "start";
	who: string;
	job: string;
	/** The project the sentence names, and the job without those words. */
	project?: { name: string; job: string };
};
export type HandoffRequest =
	| StartRequest
	/** Without a name it is about the newest job. */
	| { do: "status" | "stop"; who?: string }
	/**
	 * Calls something off or names nothing to work on, so it posts and stops
	 * nothing. Without a name it is about "the job".
	 */
	| { do: "nothing"; who?: string }
	/** About a job or the screen: the person is asked which. */
	| { do: "which"; who?: string };

/**
 * A status or stop request without the politeness around it: "So, could you
 * stop Codex, please?" → "stop Codex". Not for a job, which keeps its words.
 */
function asControl(said: string) {
	// "Okay, so stop Codex"
	const begun = withoutOpeners(
		withoutOpeners(said).replace(/^(?:so|also)[,.]? /i, ""),
	);
	// "…? Thanks." closes the same way as "…, thanks."
	const unended = begun.replace(/[.!?…]+$/u, "").replace(/\? /g, ", ");
	// The closers first: "please, Tedix" needs its comma to be one.
	const plain = withoutAddress(unended).replace(
		/,? (?:please|bitte),? /gi,
		" ",
	);
	const asked = plain.replace(POLITE_QUESTION, "");
	return {
		// "Stop Codex?" keeps its "?": without politeness it only asks about it.
		words: plain === unended && asked === plain ? begun : asked,
		/** "Could you …?", after which German puts the verb last. */
		question: asked !== plain,
	};
}

/** "Fix the title in the Website project" → Website, "Fix the title". */
function namedProject(job: string): StartRequest["project"] {
	const quote = "[\"“„”']?";
	for (const pattern of [
		`^(?<job>.+?),? (?:in|for|im|fürs?) (?:the |das )?(?:project|projekt) ${quote}(?<name>[^,]+?)${quote}[.!]*$`,
		`^(?<job>.+),? (?:in|for) (?:the|my|our) ${quote}(?<name>[^,]+?)${quote} project[.!]*$`,
	]) {
		const found = new RegExp(pattern, "i").exec(job)?.groups;
		if (found) return { name: found.name!, job: found.job! };
	}
	return undefined;
}

/** What may follow "the job" to say whose it is: "you gave", "von", "… has". */
const whose = (who: string) => [
	`,? (?:that|which|you|i|we|of|from|for|with|den|die|du|ich|wir|von|bei|für) (?:\\p{L}+ ){0,2}?${who}(?: (?:gegeben(?: hast)?|has|is \\p{L}+ing|hat|macht))?`,
	`,? ${who} (?:has|is \\p{L}+|hat|macht)(?: it| gerade)?,?`,
];

/** What may come before the word that ends a job: manners, wishes, "can you". */
const LEAD =
	"(?:please|kindly|just|maybe|perhaps|possibly|actually|now|also|then|so|okay|ok|hey|simply|really|quickly|immediately|instead|go ahead|help|try|make sure|and|let['’]?s|let|us|me|i(?:['’]d)?|we(?:['’]d)?|you(?:['’]d)?|would|could|can|will|shall|should|may|might|must|needs|mind|be|kind|enough|as|to|like|want|need|love|prefer|rather|better|have|got|wanna|do|did|is|it|possible|if|for|bitte|mal|doch|einfach|vielleicht|jetzt|sofort|schon|noch|und|dann|du|kannst|könntest|würdest|sie|können|könnten|würden|ich|wir|will|möchten?|hätten?|gerne?|dass|lass|uns|sollst|sollte|soll|musst|make|get|wieder)";
/** Age adjectives in their English degrees and German inflected forms. */
const JOB_AGE =
	"(?:(?:old|new)(?:er|est)?|earl(?:y|ier|iest)|lat(?:e|er|est)|(?:alt|ält(?:er|est)|neu(?:er|est)?|jung|jüng(?:er|st)|früh(?:er|est)?|spät(?:er|est)?)(?:e|en|em|er|es)?)";
/** What may stand between that word and the job: which one of them. */
const WHICH = `(?:${JOB_AGE}|the|that|this|these|those|a|an|my|our|your|all|every|each|both|either|any|other|another|one|two|three|\\d+(?:st|nd|rd|th)?|first|second|third|fourth|last|previous|next|current|running|pending|remaining|whole|entire|single|same|of|den|die|das|der|diesen|diese|dieses|(?:mein|unser|dein|euer|eur|ihr)(?:e|en|em|er|es)?|alle|allen|beide|beiden|jeden|jede|anderen|andere|(?:erst|zweit|dritt|viert|letzt)(?:e|en|em|er|es)|laufenden|laufende|aktuellen|aktuelle|einen|damn|please|just|bitte|mal|doch|einfach|jetzt|wieder)`;
const JOB_CHOICE = `(?:${WHICH} )*?`;
const JOB_SELECTION = `(?:(?:${WHICH} )+?(?:and|or|und|oder) )?${JOB_CHOICE}`;
/** A negative determiner in the job object, rather than a negated verb. */
const NO_JOB =
	/(?<![\p{L}\p{N}])(?:no|none|neither|kein(?:e|en|em|er|es)?|weder) /iu;
/** Two selectors can share the job noun: "neither the first nor the second job". */
const NO_SELECTION = `(?:neither ${JOB_CHOICE}nor |weder ${JOB_CHOICE}noch |${NO_JOB.source}(?:von )?)${JOB_CHOICE}`;
/** A word between an agent's name and "job": "coding", not a printer's queue. */
const KIND =
	"(?!(?:print|printer|druck|from|to|the|a|in|on|of|and|or|with|for|is|has)(?![\\p{L}]))\\p{L}+";
const JOB_NOUN =
	"(?:jobs?|agents?|tasks?|runs?|auftrag|aufträgen?|agenten|aufgaben?|lauf)";
/** Phrases about when, where, how or under what condition a command applies. */
const JOB_ADVERB =
	"(?:\\p{L}+ly|already|now|today|tonight|overnight|again|still|instead|right (?:now|away)|bitte|bloß|doch|einfach|erstmal|gerade|jetzt|noch|parallel|ruhig|schon|sofort|ungestört|vorerst|weiterhin|wieder|zunächst)";
const JOB_MODIFIER =
	"(?:after|as|at|before|by|during|for|from|if|in|on|over|through|till|until|when|while|without|ab|bei|bis|für|im|mit|nach|neben|ohne|seit|solange|vor|während|wenn|zu|zum|zur)";
const JOB_TAIL = `(?:,? ${JOB_ADVERB})*(?:,? ${JOB_MODIFIER} .+)?[.!?…]*`;
/** "The Codex job window" is a thing on the screen, not the job. */
const PART_OF_IT =
	/^[ -](?:window|tab|title|name|button|log|page|list|description|card|row|panel|file|output|dialog|notification|link|entry|icon|menu|view|history|summary|comment|label|column|timer)s?(?![\p{L}])/iu;
/** Whose it is has been said: nothing follows that the name could describe. */
const NAME_ENDS = `(?=$|[,.!?…]| (?:${JOB_ADVERB}|${JOB_MODIFIER}|right|off|down|out|up|an|auf|weg|gegeben|to|stopped|cancell?ed|abbrechen|stoppen|beenden)(?![\\p{L}]))`;
function jobObjects(who: string, ownerEnds = "") {
	return [
		`${who}(?:['’]s|['’])?(?:[ -]${KIND}){0,2}?[ -]${JOB_NOUN}`,
		...whose(who).map((owner) => `${JOB_NOUN}${owner}${ownerEnds}`),
	];
}
/** "Würg den Auftrag bloß nicht ab": the German negation comes after the job. */
const NEGATED_AFTER =
	/^(?: (?:bloß|ja|bitte|doch|jetzt|schon|mal))* (?:nicht|nie|niemals|not|never|auf keinen)(?![\p{L}])/iu;
/** "Why don't you cancel …?" asks for it, for all its "don't". */
const ASKED_NOT_TO =
	/^(?:(?:can|could|won|would)(?:['’]t|n['’]t) you|why (?:don['’]t you|not)) /iu;
/** Ways to end a job. Some are whole only with the part said later. */
const ENDS_JOB: ReadonlyArray<readonly [verbs: string, part?: string]> = [
	[
		"stopp?e?|stopping|cancel|cancell?ing|abort|aborting|halt|halting|kill|killing|terminate|terminating|end|ending|quit|quitting|close|closing|forget|nuke|axe|scrap|scrapping|discard|discarding|interrupt|withdraw|revoke|retract|get rid of|getting rid of|put a stop to|put an end to|pull the plug on|pulling the plug on|drop|dropping|beende|stoppst",
	],
	["call|calling", "off"],
	["shut|shutting", "down|off"],
	["brich|breche|würge?", "ab"],
	["wipe|wiping", "out"],
];
/** "I want it cancelled", "den Auftrag bitte abbrechen": the verb comes last. */
const GERMAN_STOP =
	"abbrechen|abzubrechen|abbricht|abbrichst|stoppen|stoppst|stoppt|beenden|beendest|anhalten";
const ENDED_LAST = `(?:(?:to be )?(?:stopped|cancell?ed|aborted|halted|killed|terminated|ended|abgebrochen|gestoppt|beendet)|to (?:stop|end)|stop|(?<german>${GERMAN_STOP}))`;

/**
 * Whether a part of the sentence says to end an agent's job: a word that ends
 * and the job as what it ends, with anything after it. So "every", "the second"
 * or "before it finishes" changes nothing, and "the video in the Codex job" is
 * not the job. `negativeObject` looks only for a negative choice of jobs.
 */
function endsNamedJob(
	words: string,
	who: string,
	negativeObject = false,
): { who: string } | undefined {
	const lead = `(?:${LEAD} )*?`;
	const selection = negativeObject ? NO_SELECTION : JOB_SELECTION;
	const jobs = [
		// After the job, a name may only describe another thing: "the job for
		// the Codex application".
		...jobObjects(who, NAME_ENDS),
		// "Stop Codex from working on the job"
		`${who} (?:from )?\\p{L}+ing(?: on| with)? ${JOB_SELECTION}${JOB_NOUN}`,
	];
	// "The Codex job, cancel it" names the job first.
	const turned = jobs.reduce(
		(said, job) =>
			said.replace(
				new RegExp(
					`^(?<thing>${selection}${job}),? (?<ask>${lead}\\p{L}+) (?:it|that|them)(?![\\p{L}])`,
					"iu",
				),
				"$<ask> $<thing>",
			),
		words,
	);
	const unquoted = turned
		.replace(QUOTED, ' "" ')
		.replace(/,\s+(?=(?:nor|noch) )/giu, " ");
	const clauses = [
		// Try the full object before splitting: "the older and the newer job".
		unquoted,
		...unquoted.split(
			/[,;.!?…—–]+| - |(?<![\p{L}\p{N}])(?:and|und|then|dann)(?![\p{L}\p{N}])/iu,
		),
	];
	for (const clause of clauses.map((part) =>
		part.replace(/\s+/g, " ").trim().replace(ASKED_NOT_TO, ""),
	)) {
		for (const job of jobs) {
			const object = `${job}(?![\\p{L}\\p{N}'’-])(?<tail>.*)$`;
			for (const [verbs, part] of ENDS_JOB) {
				const found = new RegExp(
					`^${lead}(?:${verbs})(?: off| down| out)? ${selection}${object}`,
					"iu",
				).exec(clause)?.groups;
				if (!found || PART_OF_IT.test(found.tail!)) continue;
				if (NEGATED_AFTER.test(found.tail!)) continue;
				// "Drop the Codex job into the folder" drags it there.
				if (/^ (?:into|onto|on to)(?![\p{L}])/iu.test(found.tail!)) continue;
				if (
					part &&
					!new RegExp(`(?<![\\p{L}])(?:${part})(?![\\p{L}])`, "iu").test(clause)
				)
					continue;
				return { who: found.who! };
			}
			const last = new RegExp(
				`^${lead}${selection}${job} (?:(?:${LEAD}|${WHICH}) )*?${ENDED_LAST}${JOB_TAIL}$`,
				"iu",
			).exec(clause)?.groups;
			// "The Codex job stopped" tells; a wish or a German verb asks for it.
			if (
				last &&
				(last.german ||
					/(?<![\p{L}])(?:want|needs?|like|have|get|make|should|must|möchten?|will|dass)(?![\p{L}])/iu.test(
						clause,
					))
			)
				return { who: last.who! };
		}
	}
	return undefined;
}

/**
 * Whether the words are one command whose object is an agent's job: "Terminate
 * the Codex job", "Brich den Auftrag von Codex ab". The command word is left
 * open, so an unfamiliar way to end a job asks which is meant and never reaches
 * the screen. A preposition before the job makes it a place, as in "Scroll to
 * the Codex job", and a negated or quoted sentence is no such command.
 * `ends` says a word that ends the job was said, so the words are not for the
 * screen even where they also open or click something.
 */
function namedJobCommand(
	words: string,
	who: string,
): { who: string; ends?: true } | undefined {
	const ends = endsNamedJob(words, who);
	if (ends) return { ...ends, ends: true };
	const said = words
		.replace(
			/^(?:(?:please|bitte|just|mal|einfach|doch|right (?:now|away)|now|jetzt|sofort|immediately) )+/iu,
			"",
		)
		.replace(/[ .!?…]+$/u, "")
		.trim();
	const lead =
		"(?:go ahead and |(?:i|we) (?:want|need|would like) (?:you )?to |(?:i|we)['’]d like (?:you )?to |(?:you (?:can|should|may)|du (?:kannst|sollst)) )?";
	// Not a command: negations and words of grammar. Nor one for the screen.
	const verb =
		"(?!(?:not|no|never|nicht|nie|kein\\p{L}*|a|an|the|in|on|at|to|into|for|of|from|with|and|or|is|are|was|were|what|where|which|who|how|why|when|der|die|das|den|im|am|zu|und|oder|wie|wo|wer|ist|scroll|scrolle|zoom|move|drag|swipe|show|view|inspect|zeig|zeige|read|lies|copy|kopiere|find|such|suche|save|rename|verschiebe)(?![\\p{L}'’]))\\p{L}+";
	const infinitive =
		"(?!\\p{L}*(?:zeigen|sehen|öffnen|lesen|kopieren|suchen|scrollen|schieben|speichern|klicken|benennen)$)\\p{L}+n";
	for (const object of jobObjects(who)) {
		const job = `${JOB_SELECTION}${object}`;
		const found =
			new RegExp(
				`^${lead}${verb}(?: (?:off|down|out|up))? ${job}(?:,? (?:off|down|out|up|ab|an|auf|weg))?${JOB_TAIL}$`,
				"iu",
			).exec(said) ??
			// German puts the infinitive last: "den Codex-Auftrag abbrechen".
			new RegExp(
				`^${lead}${job},?(?: ${JOB_ADVERB})* ${infinitive}$`,
				"iu",
			).exec(said);
		if (found) return { who: found.groups!.who! };
	}
	return undefined;
}

/**
 * What turns a command round: "don't", "never", "nicht", "niemals". A modal
 * stays, so that "you shouldn't stop" reads as "you should stop".
 */
const NEGATION =
	/(?<![\p{L}\p{N}])(?:(?<modal>can|could|should|would|must|may)(?:n['’]t| not)|(?:(?:bloß|ja) )?(?:don['’]t|do not|never|not|nicht(?: mehr)?|nie(?:mals)?|keinesfalls|auf keinen fall)(?: (?:ever|bloß|ja))?)(?![\p{L}\p{N}'’])/iu;

/**
 * "Don't cancel the Codex job", "Brich den Codex Auftrag nicht ab": without
 * its negation it is a command on an agent's job, and not one for the screen.
 */
function negatedJobCommand(words: string, who: string) {
	const noJob = NO_JOB.test(words) && endsNamedJob(words, who, true);
	if (noJob) return noJob;
	if (!NEGATION.test(words)) return undefined;
	const meant = words.replace(NEGATION, "$<modal>").replace(/\s+/g, " ").trim();
	// "Don't click the Codex job" is about what the screen shows.
	const command = namedJobCommand(meant, who);
	return worksScreen(meant) && !command?.ends ? undefined : command;
}

/** A job that should keep going, with an explicit continuation after its name. */
function continuedJob(words: string, who: string) {
	const lead = `(?:${LEAD} )*?`;
	const manner = `(?: ${JOB_ADVERB})*`;
	// German can put a modifier before the verb as well as after it.
	const middle = `${manner}(?: ${JOB_MODIFIER} [^,;.!?…]+?)?`;
	const running = "weiter(?: ?laufen| ?arbeiten| ?machen)|laufen";
	const frames = [
		["(?:keep|leave) ", `${manner} (?:running|going|alone)`],
		["let ", `${manner} (?:run|continue(?: running)?|finish)`],
		["lass(?:e|t|en)? ", `${middle} (?:${running})`],
		["", `${middle} (?:${running}) lassen`],
	] as const;
	for (const job of jobObjects(who)) {
		for (const [before, after] of frames) {
			const kept = new RegExp(
				`^${lead}${before}${JOB_SELECTION}${job}${after}${JOB_TAIL}$`,
				"iu",
			).exec(words)?.groups;
			if (kept) return { who: kept.who! };
		}
	}
}

/**
 * "Ask Codex to fix the title", "What is Codex doing?", "Stop Codex". Only for
 * these agents, so other sentences stay normal tasks.
 */
export function handoffRequest(
	text: string,
	agents: readonly string[],
	jobs?: () => readonly Pick<HandedJob, "who">[],
): HandoffRequest | undefined {
	// A correction opens like "No, Tedix, please …" and is still about a job.
	const said = withoutOpeners(
		text.normalize("NFC").replace(/\s+/g, " ").trim(),
	);
	const request = withoutOpeners(withoutAdditiveOpener(said));
	// "Claude" is enough for "Claude Code".
	const agentNames = agents.flatMap((name) => [name, name.split(" ", 1)[0]!]);
	const names = agentNames
		.sort((a, b) => b.length - a.length)
		.map((name) => name.replace(/[^\p{L}\p{N} ]/gu, "\\$&"));
	if (!names.length) return undefined;
	const who = `(?<who>${names.join("|")})`;
	const control = asControl(request);
	const findIn = (
		words: string,
		...patterns: string[]
	): Record<string, string | undefined> | undefined => {
		for (const pattern of patterns) {
			const found = new RegExp(`^${pattern}$`, "i").exec(words);
			if (found) return found.groups ?? {};
		}
		return undefined;
	};
	const find = (...patterns: string[]) => findIn(request, ...patterns);
	// "Tedi, open Mail" is said to Control Mac itself.
	const called = names.filter((name) => name.toLowerCase() !== "tedi");
	const status = findIn(
		control.words,
		`(?:what(?:'s| is|’s) ${who} doing|how is ${who} (?:doing|getting on)|is ${who} (?:done|finished|ready)(?: yet)?)[?.!]*`,
		"(?:what(?:'s| is|’s) (?:it|the agent) doing|how is (?:it|the job) going|is (?:it|the job) (?:done|finished)(?: yet)?)[?.!]*",
		"(?:was macht (?:er|sie|es|der agent)(?: gerade)?|wie weit ist (?:er|sie|es|der auftrag))[?.!]*",
		`(?:was macht ${who}(?: gerade)?|wie weit ist ${who}|ist ${who} (?:schon )?fertig)[?.!]*`,
	);
	if (status) return { do: "status", ...(status.who && { who: status.who }) };
	// "Stop Codex?" only asks about it. "Forget Codex" does not say to stop it.
	const end = control.words.includes("?")
		? undefined
		: ending(
				control.words.replace(/[.!]+$/u, ""),
				agentNames,
				control.question,
			);
	if (end?.what === "agent" || end?.what === "job")
		return {
			do: end.how === "stop" ? "stop" : "nothing",
			...(end.who && { who: end.who }),
		};
	// "Let Codex jobs run" keeps existing jobs; "Let Codex fix the title" starts one.
	const continued = continuedJob(control.words, who);
	if (continued)
		return !jobs || jobs().some((job) => jobIsFor(job, continued.who))
			? { do: "nothing" }
			: undefined;
	// "Codex, never mind" and "Never mind, Codex" are no job, and "never mind"
	// does not say which job to stop. "Tedi, never mind" calls off what Control
	// Mac itself is doing, unless it is to be passed on: "Ask Tedi to …".
	const pause = "[,.:;!?…—–-]";
	const other = `(?<who>${called.join("|")})`;
	const words = "(?:to )?(?<words>.+)";
	const germanAsk = "(?:sag|sage|bitte|frag|frage)";
	const forms: [pattern: string, addressed: boolean][] = [
		[`(?:ask|tell|${germanAsk}) ${who}(?:${pause}| )+${words}`, true],
		// "Get Codex running" may be about the app.
		[`(?:get|have|let|lass) ${who}(?:${pause}| )+${words}`, false],
	];
	if (called.length)
		forms.push(
			[`${other} ?${pause}(?:${pause}| )*${words}`, true],
			[`${other} ${words}`, false],
			[`(?<words>.+?)${pause} ?${other}[.!?]*`, true],
		);
	for (const [pattern, addressed] of forms) {
		const found = find(pattern);
		const said = found && saidToAgent(found.words!);
		if (said === "off" || (addressed && said === "unclear"))
			return { do: "nothing", who: found!.who! };
	}
	const start = find(
		`(?:ask|tell|get) ${who} to (?<job>.+)`,
		`(?:have|let) ${who} (?<job>.+)`,
		`(?:hand|give) (?:this|it) to ${who}[:,] (?<job>.+)`,
		`(?:über)?gib (?:das|es) an ${who}[:,] (?<job>.+)`,
		`lass ${who} (?<job>.+)`,
		`${germanAsk} ${who}(?: noch,|,)? (?:dass (?:er|sie|es) |er soll |sie soll )?(?<job>.+)`,
		`${who} soll (?<job>.+)`,
		...(called.length ? [`(?<who>${called.join("|")})[,:] (?<job>.+)`] : []),
	);
	if (!start) {
		// "Quit the Codex job" names no app to quit, and "… and open Mail" does
		// not make the rest a screen instruction.
		const command = namedJobCommand(control.words, who);
		// What is to go on asks for nothing, and is not for the screen either.
		// "Cancel the Codex job, not the other one" is a command all the same.
		const kept = !command && negatedJobCommand(control.words, who);
		if (kept && (!jobs || jobs().some((job) => jobIsFor(job, kept.who))))
			return { do: "nothing" };
		if (worksScreen(control.words) && !command?.ends) return;
		// A name alone doesn't make an instruction about a job. Look for a
		// command on its job, a direct job-control question, a question about its
		// activity, or "kill", which can end either the app or the job and must
		// never choose for you.
		const stopQuestion = ending(
			control.words
				.replace(/^(?:did|do|should) you /i, "")
				.replace(/[?.!]+$/u, ""),
			agentNames,
		);
		const termination = findIn(
			control.words,
			`kill ${who}[?.!]*`,
			"kill the job[?.!]*",
		);
		const about =
			command ??
			termination ??
			(stopQuestion?.how === "stop" &&
			(stopQuestion.what === "agent" || stopQuestion.what === "job")
				? stopQuestion
				: jobActivityQuestion(control.words, agentNames));
		if (!about || (jobs && !jobs().some((job) => jobIsFor(job, about.who))))
			return;
		return { do: "which", ...(about.who && { who: about.who }) };
	}
	// "Hand this to Codex: never mind"
	if (saidToAgent(start.job!) !== "work")
		return { do: "nothing", who: start.who! };
	const project = namedProject(start.job!);
	return {
		do: "start",
		who: start.who!,
		job: start.job!,
		...(project && { project }),
	};
}

/** The open folder on this Mac as a place for jobs. */
export function folderPlace(
	folder: OpenFolder | undefined,
	{ who, job }: StartRequest,
	show: () => void,
): JobPlace | { missing: string } {
	if (!folder)
		return {
			missing:
				"Choose a folder to work in first. Then a coding app or a tedi can take this.",
		};
	const { agent, names } = findAgent(folder, who);
	if (!agent)
		return {
			missing: names.length
				? `${who ? `${who} is not ready on this Mac. ` : ""}Who should do it: ${new Intl.ListFormat("en", { type: "disjunction" }).format(names)}?`
				: "No coding app or tedi is ready on this Mac yet.",
		};
	return {
		where: `folder ${folder.name}`,
		agent: {
			label: agent.label,
			reference: { type: "external_agent", id: agent.executor },
		},
		filing: { projectId: folder.target.projectId },
		job,
		call,
		show,
	};
}

async function lastRun(
	{ call }: JobPlace,
	id: string,
): Promise<ListWorkItemAttemptsResult["data"][number] | undefined> {
	const { data } = await call<ListWorkItemAttemptsResult>(
		"workItems/listAttempts",
		{
			id,
			limit: 1,
		},
	);
	return data[0];
}

type Run = ListWorkItemAttemptsResult["data"][number];

/** Tedix's state rules the operation out, unlike a denial or a lost reply. */
const isConflict = (error: unknown) =>
	(error as { code?: unknown }).code === "CONFLICT";

/**
 * A run that looks like one the server no longer stops, though it takes the
 * task back. By this Mac's clock, so the server has the last word. A paused run
 * is stopped like any other while its hold lasts.
 */
const isIdle = ({ expiresAt }: Run) =>
	!!expiresAt && Date.parse(expiresAt) <= Date.now();

/**
 * Hands a longer job to a coding app or a tedi while Control Mac goes on
 * listening. Each job is a normal task, so it stays on the Work page and goes
 * on when Control Mac or Tedix closes.
 */
export function macHandoff(
	findPlace: (
		request: StartRequest,
	) => Promise<JobPlace | { missing: string }> | JobPlace | { missing: string },
	/**
	 * Called once for each job that ends or asks something while its owner is
	 * here. Otherwise the owner hears of it when they ask.
	 */
	news: (job: HandedJob) => void,
	/** Who is here now. Nothing when signed out. */
	owner: () => JobOwner | undefined,
	pollMs = POLL_MS,
) {
	type Entry = {
		job: HandedJob;
		place: JobPlace;
		owner: JobOwner;
		posting?: Promise<void>;
		/** Tedix confirmed the job, so its state can be read there. */
		posted?: boolean;
		stopRequested?: boolean;
		/** Once cancellation was sent, the job is never offered to be started. */
		cancelSent?: boolean;
		/** The newest run last read. */
		run?: Run;
		/** The run whose question the person was already told. */
		asked?: string;
		/** The run whose failure the person was already told. */
		failed?: string;
		/** A stop for this run: taken by Tedix, or sent with the reply lost. */
		stop?: { run: string; taken: boolean };
		/** The stop in progress, shared by a repeated one. */
		stopping?: Promise<HandedJob | void>;
	};
	/** Oldest first. A job is listed from the moment it is posted. */
	const jobs: Entry[] = [];
	const find = (id: string) => jobs.findLast(({ job }) => job.id === id);
	const here = (entry: Entry) => sameOwner(entry.owner, owner());
	const mine = (id: string) => {
		const entry = find(id);
		return entry && here(entry) ? entry : undefined;
	};

	/**
	 * Tedix may still change it: also after a stop that it did not confirm, and
	 * after failed runs while the task stays open.
	 */
	const isLive = ({ job, posted }: Entry) =>
		isOpen(job) ||
		(!!posted && (job.state === "stop_unconfirmed" || job.state === "failed"));

	const change = (
		entry: Entry,
		state: HandedJob["state"],
		answer?: string | null,
	) => {
		const { job } = entry;
		if (!isLive(entry) || job.state === state) return;
		job.state = state;
		delete job.held;
		delete job.paused;
		delete job.stopAsked;
		delete job.onHold;
		job.answer = answer || undefined;
		if (["waiting", "running", "retrying"].includes(state) || !here(entry))
			return;
		if (state === "failed") {
			if (entry.failed === entry.run?.id) return;
			entry.failed = entry.run?.id;
		}
		// The answer to a stop in progress already says how the job ended instead.
		if (entry.stopping && state !== "stopped" && state !== "needs_you") return;
		news({ ...job });
	};

	/** What a stop answers: nothing once it worked, else what the job is now. */
	const unstopped = (
		{ job }: Entry,
		answer = UNSURE,
	): HandedJob | undefined => {
		if (job.state === "stopped") return;
		return isOpen(job) || job.state === "failed"
			? { ...job, state: "stop_unconfirmed", stopAsked: false, answer }
			: { ...job };
	};

	const cancel = async (
		entry: Entry,
		/** For a cancellation Tedix refuses because the run is still going. */
		stopInstead?: (run: Run) => Promise<HandedJob | void>,
	): Promise<HandedJob | void> => {
		const { job, place } = entry;
		entry.cancelSent = true;
		delete job.held;
		// The run this Stop was decided on, if one had started.
		const decided = entry.run?.id;
		try {
			await place.call("workItems/cancel", {
				id: job.id,
				reason: "Stopped by voice.",
			});
			change(entry, "stopped");
			return;
		} catch (error) {
			const answer = notStopped(error);
			// A lost reply may still mean the cancellation went through, and a refused
			// one that the job started or ended. Only a new stop cancels again.
			const read = await refresh(entry).then(
				() => true,
				() => false,
			);
			const { run } = entry;
			if (
				stopInstead &&
				read &&
				isConflict(error) &&
				here(entry) &&
				job.state === "running" &&
				run &&
				// A newer run is left for the person to ask about again.
				(!decided || run.id === decided)
			)
				return stopInstead(run);
			if (isLive(entry) && job.state !== "running") {
				change(entry, "stop_unconfirmed");
				job.answer = answer;
			}
			const replaced =
				read &&
				isConflict(error) &&
				job.state === "running" &&
				!!decided &&
				!!run &&
				run.id !== decided;
			return unstopped(entry, replaced ? NEWER_RUN : answer);
		}
	};

	const post = async (entry: Entry, description?: string) => {
		const { job, place } = entry;
		let created: WorkItem;
		try {
			created = await place.call<WorkItem>("workItems/create", {
				title: job.title,
				...(description === undefined ? {} : { description }),
				executorReference: place.agent.reference,
				...place.filing,
			});
		} catch (error) {
			const why = refusal(error);
			if (why !== undefined) {
				job.state = "refused";
				job.answer = why;
				// Kept only for an owner who left before hearing it.
				if (here(entry)) jobs.splice(jobs.indexOf(entry), 1);
			} else if (entry.stopRequested) {
				job.state = "stop_unconfirmed";
			}
			return;
		}
		job.id = created.id;
		entry.posted = true;
		job.state = "waiting";
		delete job.answer;
		if (entry.stopRequested) {
			// A stop during create must reach cancellation before any acceptance.
			if (here(entry)) await cancel(entry);
			else change(entry, "stop_unconfirmed", UNSURE);
			void watch(entry);
			return;
		}
		try {
			await place.call("workItems/accept", {
				id: created.id,
				expectedWorkItemVersion: created.version,
				acceptanceContract: { version: 1, doneLooksLike: job.title },
			});
		} catch (error) {
			// A stop may have finished while the acceptance reply was on its way.
			if (job.state === "waiting" && !entry.cancelSent)
				job.held =
					error instanceof OsCallError && error.code === "FORBIDDEN"
						? "Posted. An owner or admin has to accept it before it starts"
						: "Posted, but not started. Open it to start it";
		}
		// A stop asked meanwhile decides what the start answer may say.
		await entry.stopping?.catch(() => {});
		void watch(entry);
	};

	const refresh = async (entry: Entry) => {
		const { job, place } = entry;
		if (!isLive(entry)) return;
		const run = await lastRun(place, job.id);
		entry.run = run;
		const ended = !!run && ENDED.includes(run.runtimeState);
		// A run that lost its computer goes back in line, a question is not an end,
		// and a run that succeeded or was stopped speaks for itself.
		const failed =
			ended &&
			run.runtimeState !== "expired" &&
			![...DONE, "expired", "waiting_on_user", "cancelled"].includes(
				run.outcome ?? "",
			);
		const expired =
			!!run && (run.runtimeState === "expired" || run.outcome === "expired");
		// A run is one try. The task says whether the job is over, and runs do not
		// show a cancellation.
		const item =
			entry.cancelSent ||
			job.state === "stop_unconfirmed" ||
			job.state === "failed" ||
			failed ||
			expired
				? await place.call<Pick<GetWorkItemResult, "workItem" | "readiness">>(
						"workItems/getById",
						{ id: job.id, includeRunState: true },
					)
				: undefined;
		const disposition = item?.workItem.disposition;
		if (disposition === "cancelled") return change(entry, "stopped");
		if (disposition === "completed") return change(entry, "done", run?.summary);
		if (!run) return;
		if (!ended) {
			change(entry, "running");
			if (job.state === "running") {
				job.paused = run.runtimeState === "paused";
				job.stopAsked = !!entry.stop?.taken && entry.stop.run === run.id;
			}
			return;
		}
		// A run that lost its computer goes back in line, unless the task is held.
		const unconfirmed = job.state === "stop_unconfirmed";
		if (expired) {
			if (unconfirmed) return;
			change(entry, "waiting");
			job.onHold = item?.workItem.dispatchState === "held";
			job.answer = job.onHold ? ON_HOLD : undefined;
			return;
		}
		if (run.outcome === "waiting_on_user") {
			// A question from before the stop is no news.
			if (unconfirmed && entry.asked === run.id) return;
			entry.asked = run.id;
			return change(entry, "needs_you", run.summary);
		}
		if (run.outcome && DONE.includes(run.outcome))
			return change(entry, "done", run.summary);
		if (run.outcome === "cancelled")
			return change(entry, "stopped", run.summary);
		// No more runs start at the failure limit, or on a task that is held.
		if (
			item?.readiness?.attemptLimitReached ||
			item?.workItem.dispatchState === "held"
		)
			return change(entry, "failed", run.summary);
		// An unreadable limit does not undo a failure already known to be the last.
		if (unconfirmed || (job.state === "failed" && entry.failed === run.id))
			return;
		change(entry, "retrying", RETRY);
	};

	const watch = async (entry: Entry) => {
		const { place } = entry;
		const since = Date.now();
		const often = place.pollMs ?? pollMs;
		while (isLive(entry) && Date.now() - since < DAY_MS) {
			// Tedix may be restarting: a read that fails is tried again.
			await refresh(entry).catch(() => {});
			await delay(
				(place.pollMs && Date.now() - since > 10 * 60_000
					? Math.max(often, 60_000)
					: often) * (entry.job.state === "failed" ? 10 : 1),
				undefined,
				{ ref: false },
			);
		}
	};

	const halt = async (entry: Entry): Promise<HandedJob | void> => {
		const { job, place } = entry;
		if (entry.posting && (job.state === "unsure" || entry.stopRequested)) {
			entry.stopRequested = true;
			await entry.posting;
			// Posting already sent the cancellation, if there was a job to cancel.
			if (entry.posted) return unstopped(entry);
		}
		if (!entry.posted) {
			// There is nothing to stop, which is not the same as having stopped it.
			if (job.state !== "refused") job.state = "stop_unconfirmed";
			return { ...job };
		}
		await refresh(entry);
		if (!isLive(entry) || !here(entry)) return unstopped(entry);
		const { run } = entry;
		if (job.state !== "running" || !run || isIdle(run))
			return cancel(entry, (going) => stopRun(entry, going));
		return stopRun(entry, run, true);
	};

	const stopRun = async (
		entry: Entry,
		run: Run,
		/** Whether a refused stop may be followed by a cancellation. */
		mayCancel = false,
	): Promise<HandedJob | void> => {
		const { job, place } = entry;
		// Tedix takes one stop for each run.
		if (job.stopAsked) return { ...job };
		const sent = entry.stop?.run === run.id;
		try {
			// The runner ends the agent; the watch above then reports it.
			// Tedix refuses this if a newer run has started since it was read.
			await place.call("workItems/stopAttempt", {
				id: job.id,
				attemptId: run.id,
			});
		} catch (error) {
			if (refusal(error) === undefined)
				entry.stop = { run: run.id, taken: false };
			// The run may have ended by itself meanwhile.
			const read = await refresh(entry).then(
				() => true,
				() => false,
			);
			let left: HandedJob | void = undefined;
			// A run the server no longer stops may be one it lets the task go from.
			// A newer run is left for the person to ask about again.
			if (
				mayCancel &&
				read &&
				entry.run?.id === run.id &&
				isConflict(error) &&
				here(entry) &&
				isOpen(job)
			) {
				left = await cancel(entry);
				if (!left) return;
			}
			// Refusing a second stop for this run means the first one arrived.
			if (
				sent &&
				isConflict(error) &&
				job.state === "running" &&
				entry.run?.id === run.id
			) {
				entry.stop = { run: run.id, taken: true };
				job.stopAsked = true;
				return { ...job };
			}
			const replaced =
				read &&
				isConflict(error) &&
				job.state === "running" &&
				!!entry.run &&
				entry.run.id !== run.id;
			return left ?? unstopped(entry, replaced ? NEWER_RUN : notStopped(error));
		}
		entry.stop = { run: run.id, taken: true };
		if (!isOpen(job)) return unstopped(entry);
		if (job.state === "running") job.stopAsked = true;
	};

	return {
		owner,
		async start(
			request: StartRequest,
		): Promise<{ job: HandedJob } | { missing: string }> {
			if (!request.job.trim()) return { missing: "What should be done?" };
			const asked = owner();
			const place = await findPlace(request);
			if ("missing" in place) return place;
			// Finding the place takes a while: never post for someone else.
			if (!asked || !sameOwner(asked, owner())) return { missing: CHANGED };
			const text = place.job.trim();
			const short = !text.includes("\n") && text.length <= TITLE_LIMIT;
			const title = short
				? text
				: `${text
						.split("\n", 1)[0]!
						.trim()
						.slice(0, TITLE_LIMIT - 1)}…`;
			const job: HandedJob = {
				// Stands in until Tedix names the job.
				id: `posting-${crypto.randomUUID()}`,
				title,
				who: place.agent.label,
				where: place.where,
				state: "unsure",
				answer: UNSURE,
			};
			const entry: Entry = { job, place, owner: asked };
			jobs.push(entry);
			entry.posting = post(
				entry,
				short ? undefined : text.slice(0, 10_000),
			).finally(() => delete entry.posting);
			await entry.posting;
			return { job: { ...job } };
		},
		/** The owner's jobs handed over since Tedix opened, newest first. */
		jobs: (): HandedJob[] =>
			jobs
				.filter(here)
				.reverse()
				.map(({ job }) => ({ ...job })),
		/** A posted job that can keep going without this Control Mac session. */
		hasContinuingJobs: () =>
			jobs.some(
				(entry) =>
					entry.posted &&
					here(entry) &&
					!entry.job.stopAsked &&
					!entry.job.onHold &&
					!entry.job.held &&
					(entry.job.state === "running" ||
						entry.job.state === "waiting" ||
						entry.job.state === "retrying" ||
						entry.job.state === "stop_unconfirmed"),
			),
		/** One job as it is now, if its owner is still here after the read. */
		async check(id: string): Promise<HandedJob | undefined> {
			const entry = mine(id);
			if (!entry) return;
			await refresh(entry).catch((error) => {
				// An unconfirmed stop, or a failure, stays true without an answer.
				if (!["stop_unconfirmed", "failed"].includes(entry.job.state))
					throw error;
			});
			return here(entry) ? { ...entry.job } : undefined;
		},
		/** Opens the job where it was posted, whatever is open now. */
		show(id: string): void {
			const entry = find(id);
			if (entry && entry.owner.account === owner()?.account)
				entry.place.show(id);
		},
		/** Stops one job. A job that has not started is taken back. */
		async stop(id: string): Promise<HandedJob | void> {
			const entry = mine(id);
			if (!entry) return;
			entry.stopping ??= halt(entry).finally(() => delete entry.stopping);
			return entry.stopping;
		},
	};
}
