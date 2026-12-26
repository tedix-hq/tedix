export function recallTerms(query: string): string[] {
	return [
		...new Set(
			query
				.normalize("NFKC")
				.toLowerCase()
				.match(/[\p{L}\p{N}_-]+/gu) ?? [],
		),
	]
		.filter((term) => term.length >= 2)
		.slice(0, 24);
}

/**
 * English and German words that say nothing about a question's subject: the
 * stop-word files Postgres ships, plus question and modal words they lack.
 */
const EVERYDAY_WORDS = new Set(
	`i me my myself we our ours ourselves you your yours yourself yourselves he
	him his himself she her hers herself it its itself they them their theirs
	themselves what which who whom this that these those am is are was were be
	been being have has had having do does did doing a an the and but if or
	because as until while of at by for with about against between into through
	during before after above below to from up down in out on off over under
	again further then once here there when where why how all any both each few
	more most other some such no nor not only own same so than too very can
	will just don should now would could may might must shall us
	aber alle allem allen aller alles als also am an ander andere anderem
	anderen anderer anderes anderm andern anderr anders auch auf aus bei bin bis
	bist da damit dann der den des dem die das daß derselbe derselben denselben
	desselben demselben dieselbe dieselben dasselbe dazu dein deine deinem
	deinen deiner deines denn derer dessen dich dir du dies diese diesem diesen
	dieser dieses doch dort durch ein eine einem einen einer eines einig einige
	einigem einigen einiger einiges einmal er ihn ihm es etwas euer eure eurem
	euren eurer eures für gegen gewesen hab habe haben hat hatte hatten hier hin
	hinter ich mich mir ihr ihre ihrem ihren ihrer ihres euch im in indem ins
	ist jede jedem jeden jeder jedes jene jenem jenen jener jenes jetzt kann
	kein keine keinem keinen keiner keines können könnte machen man manche
	manchem manchen mancher manches mein meine meinem meinen meiner meines mit
	muss musste nach nicht nichts noch nun nur ob oder ohne sehr sein seine
	seinem seinen seiner seines selbst sich sie ihnen sind so solche solchem
	solchen solcher solches soll sollte sondern sonst über um und uns unse unsem
	unsen unser unses unter viel vom von vor während war waren warst was weg
	weil weiter welche welchem welchen welcher welches wenn werde werden wie
	wieder will wir wird wirst wo wollen wollte würde würden zu zum zur zwar
	zwischen wer wem wen wessen warum wieso darf dürfen`.split(/\s+/),
);

/** A question of only everyday words is searched as written. */
export function withoutEverydayWords(terms: string[]): string[] {
	const telling = terms.filter((term) => !EVERYDAY_WORDS.has(term));
	return telling.length ? telling : terms;
}

/** A search keeps at most this many of its least common terms. */
const LEXICAL_RECALL_MAX_TERMS = 8;

export function selectPostgresLexicalTerms(
	terms: string[],
	matches: number[],
): string[] {
	const counted = terms.map((term, order) => ({
		term,
		order,
		hits: matches.filter((mask) => (mask & (1 << order)) !== 0).length,
	}));
	// +0.5 keeps terms with one or two sampled hits beside an unsampled one.
	const rarest = Math.min(...counted.map(({ hits }) => hits)) + 0.5;
	return counted
		.filter(({ hits }) => hits + 0.5 <= rarest * 4)
		.sort((a, b) => a.hits - b.hits || a.order - b.order)
		.slice(0, LEXICAL_RECALL_MAX_TERMS)
		.map(({ term }) => term);
}
