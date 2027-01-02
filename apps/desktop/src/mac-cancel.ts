/**
 * The one reading of "stop" and "never mind" in Control Mac. A clause is taken
 * apart into the verb that ends something and what it ends. The Mac task, a
 * handed-over job, the watch and words said to an agent all ask here, so a verb
 * that one of them knows is known to all. An object of its own ("abort the
 * migration") makes the clause a request, and so does a negation or a quote.
 */
export type Ending = {
	/** Stop what goes on, or only let it be: "never mind". */
	how: "stop" | "leave";
	what:
		| "this"
		/** What Control Mac calls its own request. */
		| "task"
		/** What a coding app or a tedi was given. */
		| "job"
		/** One of the given names. */
		| "agent"
		/** Only an agent's: on the screen it can be anybody's. */
		| "run"
		| "watch"
		| "session";
	who?: string;
	/** "Skip it" can also mean a button. */
	onScreen?: true;
};

type Verb = {
	verb: string;
	/** The part that is split off: "call it off", "brich das ab". */
	off?: string;
	how: Ending["how"];
	/** German puts it last: "das abbrechen". */
	last?: true;
	/** All that it can end, when that is less than everything. */
	only?: readonly Ending["what"][];
	onScreen?: true;
};
const verbs = (
	how: Ending["how"],
	words: string,
	rest: Omit<Partial<Verb>, "verb" | "how"> = {},
): Verb[] => words.split("|").map((verb) => ({ verb, how, ...rest }));
const ITSELF = ["this", "watch"] as const;
const VERBS: readonly Verb[] = [
	...verbs("stop", "stop|stopp|stoppe|cancel|abort|halt"),
	...verbs("stop", "call", { off: "off" }),
	...verbs("stop", "brich|breche", { off: "ab" }),
	...verbs("stop", "halt|halte", { off: "an" }),
	...verbs("stop", "hör|höre", { off: "auf", only: ITSELF }),
	...verbs("stop", "stoppen|abbrechen|anhalten", { last: true }),
	...verbs("stop", "aufhören", { last: true, only: ITSELF }),
	...verbs("stop", "abbruch", { only: ["this"] }),
	...verbs("stop", "end|beende", { onScreen: true }),
	...verbs("stop", "beenden", { last: true, onScreen: true }),
	...verbs("stop", "quit|nicht mehr|aufhören", { only: ["watch"] }),
	...verbs("leave", "never mind|forget|vergiss"),
	...verbs("leave", "vergessen", { last: true }),
	...verbs("leave", "lass", { only: ["this"] }),
	...verbs("leave", "lassen", { last: true, only: ["this"] }),
	...verbs("leave", "skip|drop|scrap|leave|ignore|überspring|überspringe", {
		onScreen: true,
	}),
	...verbs("leave", "überspringen", { last: true, onScreen: true }),
];

const THIS = ["it", "that", "this", "everything", "es", "das", "alles"];
const A = "(?:the |that |this |den |die |das |diesen |diese |dieses )?";
const ENDED: ReadonlyArray<readonly [Ending["what"], RegExp]> = [
	[
		"this",
		new RegExp(
			`^(?:(?:about )?(?:${THIS.join("|")}|the (?:whole )?thing)|damit)?$`,
		),
	],
	["task", new RegExp(`^(?:about )?${A}(?:task|aufgabe)$`)],
	["job", new RegExp(`^(?:about )?${A}(?:job|agent|auftrag|agenten)$`)],
	["run", new RegExp(`^(?:about )?${A}(?:run|request|lauf|anfrage)$`)],
	["session", new RegExp(`^${A}(?:session|sharing|sitzung|freigabe)$`)],
	[
		"watch",
		new RegExp(
			`^(?:(?:the watch|watching|waiting|looking)(?: (?:for )?(?:${THIS.join("|")}))?|(?:zu )?(?:beobachten|warten|schauen))$`,
		),
	],
];

/** An answer that turns something down without a verb for it. */
const REFUSAL =
	/^(?:no|nope|don't|do not|don't do (?:it|that)|not now|wait|hold on|enough|nein|nee|nicht|nicht jetzt|warte|warte mal|genug)$/;

/** "Could you stop watching?" asks for it too. */
export const POLITE_QUESTION =
	/^(?:(?:can|could|will|would) you|(?:kannst|könntest|würdest) du|(?:können|könnten|würden) sie) /i;
const TOLD = /^(?:you can|du kannst|(?:er|sie|es) (?:soll|kann)) /;
/** Changes neither what is ended nor whether it is. */
const SOFTENER =
	/(?<![\p{L}\p{N}])(?:please|bitte|just|mal|einfach|doch|wieder|then|immediately|sofort|(?:right |for |für )?(?:now|today|jetzt|heute))(?![\p{L}\p{N}])/gu;

const simple = (clause: string) =>
	clause
		.normalize("NFC")
		.toLowerCase()
		.replaceAll("’", "'")
		.replace(/\bnever-?mind\b/g, "never mind")
		.replace(/\s+/g, " ")
		.trim();

const unsoftened = (clause: string) =>
	clause.replace(SOFTENER, " ").replace(/\s+/g, " ").trim();

function rest(said: string, { verb, off, last }: Verb): string | undefined {
	let left = ` ${said} `;
	const word = ` ${verb} `;
	if (last) {
		if (!left.endsWith(word)) return undefined;
		left = left.slice(0, 1 - word.length);
	} else {
		if (!left.startsWith(word)) return undefined;
		left = left.slice(word.length - 1);
	}
	if (!off) return left.trim();
	if (left.startsWith(` ${off} `)) return left.slice(off.length + 1).trim();
	return left.endsWith(` ${off} `)
		? left.slice(0, -off.length - 1).trim()
		: undefined;
}

/** What one clause ends, if it says nothing else. */
export function ending(
	clause: string,
	names: readonly string[] = [],
	/** It was "Could you …?", after which German puts a name before the verb. */
	question = false,
): Ending | undefined {
	const polite = simple(clause).replace(/^(?:please|bitte) /, "");
	const request = polite.replace(POLITE_QUESTION, "");
	const asked = question || request !== polite;
	const said = unsoftened(request.replace(TOLD, ""));
	// "Stop what Codex is doing" ends what Codex has.
	const doing = doingClause(said, names);
	if (doing?.clear && doing.whole) {
		const end = endingIt(doing.command, asked);
		if (end) return { ...end, what: "agent", who: doing.who };
	}
	for (const verb of VERBS) {
		const object = rest(said, verb);
		if (object === undefined) continue;
		const who = names.find((name) => simple(name) === object);
		const what = who
			? "agent"
			: ENDED.find(([, words]) => words.test(object))?.[0];
		if (
			!what ||
			(verb.only && !verb.only.includes(what)) ||
			// "Codex beenden" may quit the app, "Codex vergessen" stops nothing.
			(who && verb.last && !asked && (verb.onScreen || verb.how === "leave"))
		)
			continue;
		return {
			how: verb.how,
			what,
			...(who && { who }),
			...(verb.onScreen && { onScreen: true as const }),
		};
	}
	return undefined;
}

/** The clause is the object: "stop it", or in German "das abbrechen". */
function endingIt(command: string, asked?: boolean): Ending | undefined {
	const end =
		// "das stoppen, was …" has its pointer already.
		ending(command, [], asked) ??
		ending(`${command} das`, [], asked) ??
		ending(`das ${command}`, [], asked);
	return end?.what === "this" ? end : undefined;
}

/** After the name: "is doing", "gerade macht". Marks show as "|". */
const DOING =
	/^(?: \|)*(?: is doing|'s doing|(?: (?:\||gerade|grade|da|dort|so|eben|noch|aktuell|momentan))* (?:macht|tut))(?![\p{L}\p{N}])(?<after>.*)$/u;
/** Points ahead to the clause: "mit dem, was …", "everything what …". */
const CORRELATIVE =
	/(?:^| )(?:(?:mit )?(?:dem|das|allem|alles)|everything|all)$/;

/** A negative object pointing to the agent's work: "nichts von dem, was …". */
const NOTHING_OF_IT =
	/(?<![\p{L}\p{N}])(?:davon )?nichts(?: davon| von (?:dem|all dem|allem))?(?![\p{L}\p{N}])/u;

/**
 * "What Codex is doing", "was Codex gerade macht", with what is said before or
 * after it. A recognizer may set any mark around and inside such a clause, so
 * no mark splits it from its verb; a full stop only leaves open whether the
 * clause is what is to stop. `clear` says the clause only names the work
 * in hand; any other verb ("was Codex gerade treibt") leaves that open.
 */
function doingClause(said: string, names: readonly string[]) {
	if (!names.length || said.search(QUOTED) >= 0) return;
	const flat = said
		.replace(/(?:[,;:!?…—–]|\.(?=[\s.]|$)| - )+/gu, " | ")
		.replace(/\s+/g, " ")
		.trim();
	const bare = (part: string) =>
		part.replaceAll("|", " ").replace(/\s+/g, " ").trim();
	for (const who of names) {
		const found = new RegExp(
			`^(?<before>(?:.*? )??)(?:what(?:ever)?|was)(?: \\|)* ${simple(who)}(?![\\p{L}\\p{N}-])(?<tail>.*)$`,
			"u",
		).exec(flat)?.groups;
		if (!found) continue;
		// More to do after it makes this a longer request.
		if (/ (?:and|und|then|dann|or|oder) /u.test(found.tail!)) return;
		const lead = bare(found.before!);
		const before = lead.replace(CORRELATIVE, "");
		const after = DOING.exec(found.tail!)?.groups!.after;
		if (after !== undefined) {
			const behind = bare(after);
			const sameSentence = !/[.!?…]\s+\S/u.test(said);
			// Words on both sides say more than one thing; the first leads. So
			// does a sentence of its own: "Stop. What Codex is doing."
			const whole = !(before && behind) && sameSentence;
			// The words around a negative object can also be one split verb.
			const outer = `${lead} ${behind}`;
			const stop =
				sameSentence && NOTHING_OF_IT.test(outer)
					? ending(outer.replace(NOTHING_OF_IT, " "))
					: undefined;
			return {
				who,
				command: before || behind,
				whole,
				clear: true,
				negatedObject: stop?.how === "stop" && stop.what === "this",
			};
		}
		const parts = found.tail!.split("|");
		const command = before || (parts.length > 1 ? bare(parts.at(-1)!) : "");
		return { who, command, whole: true, clear: false };
	}
}

/**
 * The stop verb opens or closes the words, so a negation with it is about the
 * stop: "auf keinen Fall stoppen", not "don't stop until you've read …".
 */
const keepsFromStop = (words: string) =>
	NEGATED_STOP.test(words) &&
	VERBS.some(
		({ how, verb, off }) =>
			how === "stop" &&
			(`${words} `.startsWith(`${verb} `) ||
				` ${words}`.endsWith(` ${verb}`)) &&
			(!off || ` ${words} `.includes(` ${off} `)),
	);

const NEGATOR =
	/^not |(?<![\p{L}\p{N}])(?:don't|do not|never(?! mind)|no need to|nicht(?! mehr)|niemals|keinesfalls)(?![\p{L}\p{N}])/u;
const MODAL_NEGATOR =
	/^you (?:(?:can|could|may|might|must|shall|should|will|would) (?:not|never)|(?:can|could|might|must|should|would)n't|cannot|shan't|won't) (?!only\b|just\b)/u;

/** "Don't cancel", "Nicht abbrechen": what goes on is to go on. */
export function keepsOn(
	clause: string,
	names: readonly string[],
	includeCallOffs: boolean,
): boolean {
	const said = simple(clause)
		.replace(/^(?:please|bitte) /, "")
		.replace(POLITE_QUESTION, "");
	// Around a clause about an agent's work, the negation need not stand
	// next to the verb: "stopp ja nicht", "auf keinen Fall stoppen".
	const doing = doingClause(unsoftened(said), names);
	if (doing && (doing.negatedObject || keepsFromStop(doing.command)))
		return true;
	// Remove the negated modal as a unit so its verb and object can be read
	// by the same ending rules as a direct "don't".
	const negator = MODAL_NEGATOR.test(said) ? MODAL_NEGATOR : NEGATOR;
	if (!negator.test(said)) return false;
	const meant = unsoftened(said.replace(negator, " "))
		// "Nicht aufhören zu beobachten" puts the verb first.
		.replace(/^(\S+) (zu \S+)$/, "$2 $1");
	// A negated call-off also asks the request to go on.
	return (
		(includeCallOffs && !!endsHere(meant)) ||
		ending(meant, names, true)?.how === "stop"
	);
}

/**
 * What one clause ends of Control Mac's own: "stop" ends the session, "cancel"
 * only the task. A job goes on, and so does a watch.
 */
export function endsHere(clause: string): "stop" | "cancel" | undefined {
	if (REFUSAL.test(simple(clause))) return "cancel";
	const end = ending(clause);
	if (end?.what === "task") return "cancel";
	if (end?.what === "session" || (end?.what === "this" && !end.onScreen))
		return end.how === "stop" ? "stop" : "cancel";
}

const STOPS = VERBS.filter(({ how }) => how === "stop").flatMap(
	({ verb, off, last, only, onScreen }) => [
		...(onScreen || (only && !only.includes("this"))
			? []
			: ["", ...(last || (only && !off) ? [] : THIS)].map((object) =>
					[verb, object, off].filter(Boolean).join(" "),
				)),
		...(last || off || only ? [] : [`${verb} the session`, `${verb} sharing`]),
	],
);
/** Words that end in the middle of a Stop: "call it o". */
export const beginsStop = (clause: string) =>
	STOPS.some((stop) => stop !== clause && stop.startsWith(clause));

const list = (words: string) => new Set(words.split(/\s+/));
/** Words of grammar. They name nothing to work on. */
const GRAMMAR = list(
	`a an the this that these those it its itself he she they them him her his
	their i me my mine we us our you your yours who what which whose when where
	why how am is are was were be been being has have had having can could will
	would shall should may might must not no none never cannot and or but so if
	then than as because of to in on at by for from with without about into onto
	out up down off over under after away back again through against around along any
	some all every everything anything nothing something someone thing things
	stuff one each both whole entire same other more most much many just only
	also too very really quite well still yet already anymore ever maybe perhaps
	actually instead rather now later today soon here there please thanks thank
	ok okay yes yeah nope hey let lets oh ah um uh hm ahead ach äh ähm
	ein eine einen einem einer eines der die das den dem des dies diese diesen
	dieser dieses es er sie ihn ihm ihr ihre ihren ich mich mir sich mein meine meinen
	wir uns unser unsere du dich dir dein deine deinen man wer was wie wo wann
	warum bin bist ist sind seid war waren sein gewesen bleiben bleib bleibt
	werden wird werde wurde worden habe hast hat haben hatte gehabt kann kannst
	können könnte könntest soll sollst sollen sollte muss musst müssen darf will
	willst wollen würde würdest nicht nichts kein keine keinen nie niemals und
	oder aber so wenn dann als weil dass zu zum zur in im an am auf aus bei beim
	mit ohne nach von vom vor für um über unter durch gegen ab weg zurück davon
	damit daran darum etwas alles alle jeder jede sache ganze ganzen andere mehr
	sehr viel nur auch noch schon doch mal einfach eben halt bitte danke ja nein
	nee jetzt später heute gleich bald hier da wieder lieber eigentlich lass lasst
	lassen`,
);
/** Verbs that stand for any work: "do it", "stop working on that". */
export const ANY_WORK = list(
	`do does did done doing make makes made making work works worked working say
	says said saying tell told telling ask asked asking go goes going went gone
	get gets got getting need needs needed want wants wanted mean means meant
	mach mache machst macht machen gemacht tu tue tut tun getan arbeite arbeitet
	arbeiten gearbeitet sag sage sagt sagen gesagt geh geht gehen brauche
	brauchst braucht brauchen gebraucht möchte möchten`,
);
const ENDS = new Set(VERBS.filter(({ off }) => !off).map(({ verb }) => verb));
/** "I changed my mind" tells something. "I want the title fixed" asks for it. */
export const SPEAKER = /^(?:i|we|ich|wir)(?![\p{L}\p{N}])/u;
export const ASKS_FOR =
	/(?<![\p{L}\p{N}])(?:need|want|like|love|prefer|should|must|have to|can|could|will|would|let|brauchen?|möchten?|will|wollen|hätten?|soll(?:en|te|ten)?|muss|müssen|kann|können|würden?)(?![\p{L}\p{N}])/u;
export const NEGATED =
	/(?<![\p{L}\p{N}])(?:not|\p{L}+n't|cannot|never(?! mind)|no need|nicht(?! mehr)|nie|niemals|keinesfalls)(?![\p{L}\p{N}])/u;
/** "Auf keinen Fall" keeps a job going as well as "nicht". */
const NEGATED_STOP = new RegExp(
	`${NEGATED.source}|(?<![\\p{L}])kein(?:e|en|em|er|es)?(?![\\p{L}])`,
	"u",
);

/** Quoted words are text to write, not a word about the task. */
export const QUOTED =
	/"[^"]*"|“[^”]*”|„[^“”]*[“”]|«[^»]*»|(?<![\p{L}\p{N}])['‘‚`][^'’‘`]*['’‘`](?![\p{L}\p{N}])/gu;

/** The words that name something, after the first, which says what to do. */
export const named = (clause: string) =>
	clause
		.split(/[\s/]+/)
		.map((word) =>
			word
				.replace(/^[^\p{L}\p{N}"]+|[^\p{L}\p{N}"]+$/gu, "")
				.replace(/'(?:s|m|re|ve|ll|d)$/, ""),
		)
		.filter((word) => word && !GRAMMAR.has(word) && !/n't$/.test(word));

const endsNot = (clause: string) =>
	NEGATED.test(clause) &&
	VERBS.some(({ verb, off }) =>
		[verb, off].every((word) => !word || ` ${clause} `.includes(` ${word} `)),
	);

/** These make a following name a place or an ordinary noun. */
const NOT_AGENT = list(
	"in on at to from with into im auf bei von mit ins zu zum zur the a an der die das den dem ein eine einen",
);
const JOB_NOUNS = list("job agent auftrag agenten");
const ACTIVITY_QUESTION = /^(?:what(?:'s)?|how|was|wie) /;

/**
 * A question that may be asking what an agent or job is doing, as in
 * "Was treibt Codex?". A name in a screen instruction is not enough.
 */
export function jobActivityQuestion(
	words: string,
	names: readonly string[],
): { who?: string } | undefined {
	const said = unsoftened(simple(words));
	// "Stopp, was Codex gerade treibt" is no clear Stop. Ask which was meant.
	const doing = doingClause(said, names);
	if (doing && endingIt(doing.command)?.how === "stop")
		return { who: doing.who };
	if (
		!ACTIVITY_QUESTION.test(said) ||
		NEGATED.test(said) ||
		said.search(QUOTED) >= 0
	)
		return;
	const longest = names
		.filter((name) => simple(name) !== "tedi")
		.sort((a, b) => b.length - a.length);
	const who = longest.find((name) =>
		new RegExp(
			`(?<![\\p{L}\\p{N}-])${simple(name)}(?![\\p{L}\\p{N}-])`,
			"u",
		).test(said),
	);
	const left = named(who ? said.replace(simple(who), "\u0000") : said);
	const at = who
		? said
				.slice(0, said.indexOf(simple(who)))
				.trim()
				.split(" ")
		: [];
	if (
		who &&
		(NOT_AGENT.has(at.at(-1)!) ||
			at.some((word) => /^(?:i|we|you|ich|wir|du)$/.test(word)))
	)
		return;
	// "What is Codex?" asks what it is, not what it is up to.
	if (
		who &&
		/^(?:what(?: is|'s)|was ist) $/.test(said.split(simple(who))[0]!) &&
		/^[?.!]*$/.test(said.split(simple(who))[1]!)
	)
		return;
	const other = left.filter(
		(word) => word !== "\u0000" && !JOB_NOUNS.has(word) && !ANY_WORK.has(word),
	);
	if (other.length > 1) return;
	if (who) return { who };
	// Without a name, "the job" or "den Auftrag" has to be what is meant.
	if (
		/(?<![\p{L}])(?:the|den|der) (?:job|agent|auftrag|agenten)[?.!]*$/u.test(
			said,
		)
	)
		return {};
}

/**
 * What is said to an agent: "off" only calls something off, "work" names what
 * to work on, and "unclear" does neither. "Scratch that" and "refactor that"
 * read the same without knowing every verb, so neither is taken for a job.
 */
export function saidToAgent(words: string): "off" | "work" | "unclear" {
	let off = false;
	let content = false;
	let names = false;
	let asks = false;
	for (const part of simple(words.replace(QUOTED, ' "" ')).split(
		/[,;:!?…—–]+|\.(?=\s|$)|\s-\s/u,
	)) {
		const clause = part.trim();
		const ends = (said: string) =>
			REFUSAL.test(said) || REFUSAL.test(unsoftened(said)) || !!ending(said);
		// "Don't abort" tells the agent to go on.
		if (endsNot(clause)) return "work";
		if (clause.split(/ (?:and|und|then|dann) /).every(ends)) {
			off = true;
			continue;
		}
		const [first, ...more] = named(clause);
		if (!first) continue;
		content = true;
		names ||=
			first === '""' ||
			more.some((word) => !ANY_WORK.has(word) && !ENDS.has(word));
		asks ||= !SPEAKER.test(clause) || ASKS_FOR.test(clause);
	}
	if (names && asks) return "work";
	return off && !content ? "off" : "unclear";
}
