/**
 * Decides whether a figure in a note is a billing reading: how much of a plan
 * or credit balance is used or left. The words that say what the figure
 * measures decide, never the place they stand in: "Plan usage: 61%" and a
 * "Plan usage" heading over "61%" get the same answer.
 *
 * "Plan", "balance", "usage" and "quota" are also everyday words. They count
 * only when nothing else owns them: "Load balance", "Rollout plan" and
 * "Disk quota" are about something else.
 */

/** 2: names a billing reading. 1: an everyday word that can. 0: nothing does. */
export type Evidence = 0 | 1 | 2;
export type Unit = "share" | "amount";

const words = (list: string) => new Set(list.trim().split(/\s+/));

/** Who has a plan or credits here: providers, their models and our runners. */
const OWNER = words(`
	codex claude openai anthropic gemini google copilot cursor grok xai kimi
	moonshot qwen deepseek glm zai minimax mistral opencode openrouter azure
	bedrock vertex hermes devin windsurf amp droid sonnet opus haiku fable
	gpt chatgpt runner runners lane lanes provider providers model models agent
	agents tedi tedis tedix clef jev seat seats account accounts`);
/** Words that say nothing about what a figure measures. */
const NEUTRAL = words(`
	a an the this that these those its it their our your my his her whose which
	what how much many of on in at to by for from with into per as is are was
	were be been being has have had do does did will would can could should may
	might must and or but so if then than because though although whether unless
	once during within without through against near like such where why remains
	when while until since after before now today tomorrow yesterday still already only just about around roughly
	nearly almost over under up down out off not no yes also again more most less
	least very same other another each every all any some both one two three
	first second last next new old current latest live whole entire full total
	overall own shared personal private team organization org company workspace
	person user people paid free pro max plus ultra enterprise starter coding
	main actual average real high low good bad big small tool tools
	status state level levels reading readings share percentage percent
	points number figure figures value amount window windows reset resets day days
	week weeks month months hour hours monday tuesday wednesday thursday friday
	saturday sunday hit hits shows show says say said sees saw see reads read
	stands stood sits sat reached reaches gets got get goes went going comes came
	note notes check example sample synthetic demo i we you they he she me us
	them there here far see via ai api forecast forecasts`);
const BILLING = words(`
	plan plans subscription subscriptions allowance allowances credit credits
	quota quotas headroom balance balances usage pace limit limits budget used
	using use left remaining spent consumed available prepaid weekly monthly
	daily session billing billed cost costs spend`);

/**
 * What a figure measures when it is not billing. Only everyday words give way
 * to these, so a missing or an extra word here cannot show a named reading.
 */
const OTHER_WORDS = `
	tests? specs? checks? suites? coverage cpu gpu memory ram heap disk storage
	bandwidth battery cache caches traffic load node nodes shards? regions?
	replicas? clusters? servers? requests? throughput latency uptime downtime
	errors? retries bugs? issues? tickets? tasks? items? files? lines? rows?
	pages? tables? records? columns? bytes? pixels? width height opacity zoom
	contrast accuracy precision recall confidence success progress probability
	quality performance pass(?:ed|es|ing)? fail(?:ed|ing|ures?)? done
	complete[d]? finished ready resolved merged deployed migrated smaller larger
	bigger faster slower fewer higher lower better worse shorter longer likely
	expected(?!\\sto\\b) discount growth conversion churn retention signups? visitors? clicks?
	impressions? sales revenue margin market rollouts? migrations? releases?
	launch(?:es)? deploy(?:s|ments?)? builds? pipelines? projects? sprints?
	milestones? roadmap backlog features? buttons? screens? class(?:es)? phase
	color colour white weight life power energy
	raise increase reduce improve boost grow ship migrate launch`
	.trim()
	.split(/\s+/)
	.join("|");
const OTHER = new RegExp(String.raw`\b(?:${OTHER_WORDS})\b`, "i");
const OTHERS = new RegExp(OTHER.source, "gi");
const OTHER_WORD = new RegExp(`^(?:${OTHER_WORDS})$`, "i");
/** Kinds of everyday plans, usage and balances, beside the words above. */
const OTHER_OWNER =
	/^(?:action|access|backup|business|care|content|contingency|cutover|data|database|delivery|design|desk|disaster|emergency|execution|floor|food|hardware|home|incident|lesson|marketing|meal|network|office|payment|pension|port|product|query|race|recovery|release|resource|savings|sea|sleep|sound|study|system|text|tool|travel|upgrade|water|work|worker|workers|workload)$/i;
const OTHER_ENDING =
	/(?:ation|ition|ment|ility|acity|ness|ware|ancing|loading|testing|hiring|seating|training|staffing|learning|routing)$/i;
/** "61% of tests pass", "61% smaller": the words behind the figure own it. */
const OWNED_BEHIND = new RegExp(
	String.raw`^\s*(?:of\s+)?(?:(?:the|all|our|its|their|your|these|those|open|new|remaining|unit|database|api|code|line|branch|more|still|already)\s+){0,3}(?:${OTHER_WORDS})\b`,
	"i",
);

const SPAN = String.raw`(?:usage|used|use|left|remaining|limits?|quota|windows?|pace|plan|allowance|readings?|percentage)`;
/** Phrases that name a reading whatever else the sentence says. */
const NAMED = new RegExp(
	String.raw`\b(?:allowances?(?! pacing)|credits|prepaid|credit (?:balance|pool|limit|usage|use|left|hold)|(?:account|prepaid) balance|(?:plan|subscription) (?:usage|used|use|left|remaining|limits?|quota|windows?|percentage|level|readings?|allowance|pace)|(?:weekly|session|monthly|daily|\d+[- ]?h(?:ours?)?) ${SPAN}|(?:usage|rate) (?:limits?|left|remaining|windows?|readings?|percentage)|(?:used|left|remaining|usage) (?:of|on|in|from) (?:(?:the|its|your|our|their|this|each|every|my|a) )?(?:[\w-]+ )?(?:plan|subscription|quota)|(?:%|percent) of (?:the|its|your|our|their|my|a) (?:[\w-]+ )?(?:subscription|quota|(?<!(?:${OTHER_WORDS}) )plan)|plan (?:is|was|has been) (?:used|left))\b`,
	"i",
);
const USED_FIGURE =
	/(?:%|percent|points)\s(?:is |are |was |were |still |already |now )*(?:left|remaining|used|spent|consumed|of (?:the |its |your |our )?(?:budget|limit)\b)|\b(?:used|using|consumed)\s(?:(?:about|only|up to|over|around|roughly|nearly|almost|already|just|now|more than|less than)\s)*\d|\b(?:used|left|remaining)\s?[:=]\s?\d|\d\s?(?:%|percent)[^.\n]{0,20}\bresets?\b/i;
const EVERYDAY =
	/\b(?:plan|subscriptions?|quotas?|headroom|balances?|usage|pace|weekly|credit)\b/gi;

/** A label in plain words: "planUsage" and "_Plan usage_" are "plan usage". */
export const plainLabel = (text: string) =>
	text
		// "OpenAI" is one name, not "Open AI".
		.replace(/[A-Za-z]+/g, (word) =>
			OWNER.has(word.toLowerCase())
				? word
				: word.replace(/([a-z])([A-Z])/g, "$1 $2"),
		)
		.replace(/[\s_*`~-]+/g, " ")
		.trim();

/** A runner's name can also be a letter and a digit. */
const isOwner = (word: string) =>
	OWNER.has(word.toLowerCase()) || /^[a-z]\d$/i.test(word);

/** Whether a word names something of its own, such as "load" or "rollout". */
function isOther(word: string): boolean {
	const lower = word.toLowerCase();
	if (
		/^\d/.test(word) ||
		/'s$/.test(word) ||
		isOwner(word) ||
		NEUTRAL.has(lower) ||
		BILLING.has(lower) ||
		// "checked usage", "shared plan"
		(/ed$/.test(lower) && !OTHER.test(lower))
	)
		return false;
	return (
		OTHER_WORD.test(word) ||
		OTHER_OWNER.test(word) ||
		OTHER_ENDING.test(word) ||
		// A name is written with a capital: "Acme plan" can be a paid plan.
		/^[a-z]+$/.test(word)
	);
}

/** What a routing note says about its own forecast, beside the words above. */
const ROUTING_WORDS = words(`
	routing route pacing projected projection expected estimated
	chose chosen picked reserve floor burn run runs land lands end ends ending
	reach reaches`);

/** Whether no word of a text says that it is about something else. */
export const namesNothingElse = (text: string): boolean =>
	(plainLabel(text).match(/[A-Za-z][\w']*/g) ?? []).every(
		(word) =>
			ROUTING_WORDS.has(word.toLowerCase()) || !isOther(word.toLowerCase()),
	);

/** How far the words that belong to an everyday word can reach. */
const NEAR = 80;
const wordBefore = (text: string, at: number) =>
	/([\w']+) $/.exec(text.slice(Math.max(0, at - NEAR), at))?.[1];

/** Whether another subject owns the everyday word at this place. */
function isOwned(text: string, start: number, word: string): boolean {
	const before = wordBefore(text, start);
	const from = start + word.length;
	const behind = text.slice(from, from + NEAR);
	// "weekly active users"
	if (/^weekly$/i.test(word))
		return isOther(/^ ([\w']+)/.exec(behind)?.[1] ?? "the");
	if (before && isOther(before)) return true;
	// "balance of the nodes", "usage of the new button", "plan for the launch"
	const of =
		/^ (?:of|for|to|between|across|over|by|in)((?: [\w']+){1,4})/i.exec(behind);
	if (!of) return false;
	const named = of[1]!
		.trim()
		.split(" ")
		.find((next) => !NEUTRAL.has(next.toLowerCase()));
	return named !== undefined && isOther(named);
}

/** Everyday billing words that nothing else owns. */
function everydayWords(text: string): string[] {
	return [...text.matchAll(EVERYDAY)].flatMap((match) =>
		isOwned(text, match.index, match[0]) ? [] : [match[0].toLowerCase()],
	);
}

/** Whether a text names a provider, a model or a runner. */
export const hasOwner = (text: string) =>
	(text.match(/[\w']+/g) ?? []).some(isOwner);

/** Words that say an amount was charged, or what is left of one. */
const CHARGE = String.raw`(?:costs?|costing|spen[dt]s?|spending|bill(?:s|ed|ing)?|charg(?:es?|ed|ing)|invoiced|balance|runway|usage|used)`;
const CHARGES = new RegExp(String.raw`\b${CHARGE}\b`, "i");
/** What people pay Tedix for, but not a page such as tedix.example. */
const TEDIX = /\btedix\b(?!\.\w)/i;
const TEDIX_CHARGE = new RegExp(
	String.raw`\b(?:${CHARGE}|paid|pays?|plans?|subscriptions?|invoices?|fees?|prices?|owed?s?|due|left|remaining|renew(?:s|ed|al)?)\b`,
	"i",
);
const AMOUNT = String.raw`(?:[$€£]\s?\d|(?:usd|eur)\s?\d|\d)`;
/** Words that can stand between a name and what it charged. */
const FILLER = String.raw`(?:(?:has|have|had|is|was|were|will|would|be|been|already|now|then|also|so far|only|just|total|own)\s+){0,3}`;
/** "OpenAI billed", "the lane has spent", "Codex has $12", "model usage". */
const OWNER_CHARGED = new RegExp(
	String.raw`\b([a-z][\w-]*)(?:'s)?\s+(?:${FILLER}(?:(?:output|input|calls?|inference|requests?|api) )?${CHARGE}\b|(?:has|had|with|at)\s+${AMOUNT})`,
	"gi",
);
/** "billed by OpenAI", "paid to Anthropic", "the cost of running the agent". */
const CHARGED_BY = new RegExp(
	String.raw`\b(?:${CHARGE}|paid|pays?)\s+(?:(?:by|to|from|of|for|on|with|running|using|the|this|that|our|your|its|an?)\s+){0,4}([a-z][\w-]*)`,
	"gi",
);
/** "this run", "run costs": not "we run a shop" or "the print run". */
const AGENT_RUN =
	/\b(?:(?:this|that|the|these|each|every|per|an?|one|last|previous|agent|task|\d+) (?:runs?|attempts?)|(?:runs?|attempts?) (?:costs?|spend|spent|billed|charged|usage)|running (?:this|the) task)\b/gi;
const TOKENS = /\btokens?\b/gi;
/** "output tokens" are a model's; "drink tokens" are not. */
const MODEL_TOKENS =
	/^(?:input|output|cached?|uncached|reasoning|prompt|completion|context|llm|million|thousand|billion|[kmb])$/i;
/** Readings that only a paid plan has: not a "travel allowance" or a credit card. */
const PLAN_READING =
	/\b(?:allowances?|credits|credit (?:balance|pool|limit|hold|usage|left)|(?:prepaid|account) balance|settled (?:charge|spend)|(?:plan|subscription) (?:usage|limits?|balance|costs?)|(?:workspace|organi[sz]ation) (?:plan|subscription))\b/gi;

/** Verbs in front of a charge do not own it: "includes run costs". */
const COUNTS_IN =
	/^(?:include[sd]?|including|exclud(?:es|ing)|covers?|adds?|plus|minus|equals?|exceeds?|average[sd]?|reports?|estimates?|approximately|approx|combined|actual|provider|net|gross)$/;
/** "travel agents", "print run", "gym subscription": the first word owns it. */
function ownerBefore(text: string, at: number): boolean {
	const before = wordBefore(text, at)?.toLowerCase();
	return before !== undefined && !COUNTS_IN.test(before) && isOther(before);
}

/** Whether a match stands alone, without a word in front that owns it. */
const unowned = (text: string, pattern: RegExp) =>
	[...text.matchAll(pattern)].some(({ index }) => !ownerBefore(text, index));

/** Everyday words among the owners: another word in front can own them. */
const OWNED_KIND = /^(?:runner|lane|provider|model|agent)s?$/i;
/** What a provider bills for. */
const MODEL_WORK =
	/^(?:runs?|attempts?|tokens?|calls?|inference|requests?|api|input|output)$/i;

/** Whether this word is a provider, a model or a runner of ours here. */
function paysForAgents(text: string, word: string, at: number): boolean {
	// "Q4 spend" and "paid on account" name no runner.
	if (!OWNER.has(word.toLowerCase()) || /^(?:seat|account)s?$/i.test(word))
		return false;
	// "the model railway" and "Google Ads", but "the model calls"
	const next = /^ ([\w']+)/.exec(text.slice(at + word.length))?.[1];
	return (
		!(OWNED_KIND.test(word) && ownerBefore(text, at)) &&
		(!next ||
			!isOther(next.toLowerCase()) ||
			MODEL_WORK.test(next) ||
			CHARGES.test(next))
	);
}

/**
 * Whether money in a text is what Tedix, a model provider or a run costs. The
 * one who charges or what was paid for decides. "Spent", "left" or "balance"
 * alone never do: those amounts are the customer's own.
 */
export function isAgentCharge(label: string): boolean {
	const text = plainLabel(label);
	if (unowned(text, PLAN_READING)) return true;
	if (TEDIX.test(text) && TEDIX_CHARGE.test(text)) return true;
	if (
		[...text.matchAll(OWNER_CHARGED)].some(({ 1: word, index }) =>
			paysForAgents(text, word!, index),
		) ||
		[...text.matchAll(CHARGED_BY)].some(({ 0: all, 1: word, index }) =>
			paysForAgents(text, word!, index + all.length - word!.length),
		)
	)
		return true;
	if (
		[...text.matchAll(TOKENS)].some(({ index }) => {
			const before = wordBefore(text, index);
			return !ownerBefore(text, index) || MODEL_TOKENS.test(before ?? "");
		})
	)
		return true;
	return CHARGES.test(text) && unowned(text, AGENT_RUN);
}

/** What the words of a label or a sentence say about a figure beside them. */
export function billingEvidence(label: string, unit: Unit): Evidence {
	const text = plainLabel(label);
	const named = NAMED.exec(text);
	// "Memory usage limit" and "disk quota left" keep their own subject.
	if (named) {
		const before = wordBefore(text, named.index);
		const strong = /allowance|credit|prepaid|subscription|weekly|plan/i.test(
			named[0],
		);
		if (strong || !before || !isOther(before)) return 2;
	}
	const found = everydayWords(text);
	const used = USED_FIGURE.test(text);
	// A credit balance is an amount. A share of a balance says nothing alone.
	const counted =
		unit === "share"
			? found.filter((word) => !/^balances?$/.test(word))
			: found;
	const owner = hasOwner(text);
	if (found.length && /\b(?:used|left|remaining)\b/i.test(text)) return 2;
	if (found.length && (owner || used || new Set(found).size > 1)) return 2;
	// "Runner memory used 61%" is about the memory.
	if (owner && used && !namesOtherSubject(text)) return 2;
	return counted.length || used ? 1 : 0;
}

/** Whether a text says what its figure measures, and that is not billing. */
export function namesOtherSubject(label: string): boolean {
	const text = plainLabel(label);
	// "The test runner used 61%" is about the runner.
	return [...text.matchAll(OTHERS)].some(
		({ 0: word, index }) =>
			!isOwner(/^ ([\w']+)/.exec(text.slice(index + word.length))?.[1] ?? ""),
	);
}

const CUSTOMERS =
	/\b(?:ads?|advertising|campaigns?|clients?|customers?|marketing|office|travel|shipping|printing|orders?|invoices?|rent|salary|salaries)\b/i;
const FOR_AGENTS =
	/\b(?:allowances?|credits?|tokens?|runners?|lanes?|attempts?|models?|providers?|agents?|subscriptions?|runs?)\b/i;

/** Whether a text is about an organization's own business, not about agents. */
export const isCustomers = (text: string) =>
	CUSTOMERS.test(text) && !FOR_AGENTS.test(text);

/** The clause around a figure: "tests are at 61%" in a longer sentence. */
function clauseAround(sentence: string, start: number, end: number): string {
	const breaks = /[,;()]\s|\s[–—-]\s|\b(?:and|but)\b/gi;
	const then =
		/\b(?:during|while|when|whereas|after|before|until|since|because|on|in|for|by|at|with|from)\b/i;
	let from = 0;
	let to = sentence.length;
	for (const match of sentence.matchAll(breaks)) {
		const after = match.index + match[0].length;
		if (after <= start) from = after;
		else if (match.index >= end) {
			to = match.index;
			break;
		}
	}
	// "61% during the build", "61% on this task": where or when, not what.
	const when = sentence.slice(end, to).search(then);
	// "61%, plan for the rollout" names its subject there.
	const named = when >= 0 && sentence.slice(end, end + when).search(EVERYDAY);
	return sentence.slice(from, when < 0 || named !== -1 ? to : end + when);
}

/** The part of a long line that can belong to a figure in it. */
function near(text: string, at: number, until: number) {
	const from = Math.max(0, at - 5 * NEAR);
	return {
		sentence: text.slice(from, until + 5 * NEAR),
		start: at - from,
		end: until - from,
	};
}

/** Whether the words right behind a figure say that it measures something else. */
export const isOwnedBehind = (behind: string) =>
	OWNED_BEHIND.test(plainLabel(behind.slice(0, 2 * NEAR)));

/** "Load balance", "Seating plan": an everyday word, owned by something else. */
export function isOwnedLabel(label: string): boolean {
	const text = plainLabel(label);
	return text.search(EVERYDAY) >= 0 && everydayWords(text).length === 0;
}

/** A sentence, and what it belongs to when its label is somewhere else. */
export interface FigureContext {
	/** Headings, cells or keys over the figure, nearest first. */
	labels?: readonly string[];
	/** The rest of a sentence that was wrapped, or the words beside a value. */
	before?: string;
	behind?: string;
	/** The sentence is a value and nothing that says what it measures. */
	bare?: boolean;
}

/**
 * Whether the share at this place is a billing reading. The nearest words
 * decide; a label that names another subject ends the search.
 */
export function isBillingShare(
	text: string,
	at: number,
	until: number,
	{ labels = [], bare = false }: FigureContext = {},
): boolean {
	const { sentence, start, end } = near(text, at, until);
	if (isOwnedBehind(sentence.slice(end))) return false;
	const clause = clauseAround(sentence, start, end);
	const inClause = billingEvidence(clause, "share");
	if (inClause === 2) return true;
	if (namesOtherSubject(clause) || isOwnedLabel(clause)) return false;
	const inSentence = billingEvidence(sentence, "share");
	if (inSentence === 2) return true;
	if (isCustomers(sentence)) return false;
	const own = inClause || inSentence;
	for (const label of labels) {
		const alone = billingEvidence(label, "share");
		if (alone === 2) return true;
		if (namesOtherSubject(label) || isOwnedLabel(label)) return false;
		if (!alone) continue;
		// "Weekly" over "Codex: 61%", but not "Plan" over a sentence of its own.
		if (bare || own || billingEvidence(`${label} ${clause}`, "share") === 2)
			return true;
	}
	return own > 0;
}

/**
 * Whether a share says itself, or by its nearest label, that it measures
 * something else. A share that says nothing is not cleared by this.
 */
export function hasOwnSubject(
	text: string,
	at: number,
	until: number,
	{ labels = [] }: FigureContext = {},
): boolean {
	const { sentence, start, end } = near(text, at, until);
	if (isOwnedBehind(sentence.slice(end))) return true;
	const texts = [clauseAround(sentence, start, end), labels[0] ?? ""];
	return (
		texts.every((said) => billingEvidence(said, "amount") === 0) &&
		texts.some((said) => namesOtherSubject(said) || isOwnedLabel(said))
	);
}
