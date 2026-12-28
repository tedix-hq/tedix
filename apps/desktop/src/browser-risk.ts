/**
 * Which steps of a tedi the person confirms first: those that may send, buy,
 * delete or give access. Both functions run in the page, in a world its scripts
 * cannot reach, so they hold everything they need themselves.
 *
 * They judge by what a control says and is. A page can disguise one: a button
 * that says “Next” and sends by script is not found here. A form that loads a
 * new page is caught again when it is sent, whatever its button said.
 */

/** What the step does, for the question. */
export type RiskyStep =
	| { how: "press" | "submit" | "download"; text: string }
	| { how: "key"; text: string; key: string }
	| { how: "drop" | "choose"; text: string; onto: string };

/** Whether these words may stand for sending, buying, deleting or allowing. */
export function saysRisk(text: string) {
	const words = {
		en: "send|submit|post|publish|reply|comment|tweet|share|invite|buy|purchase|order|checkout|check out|pay|donate|subscribe|unsubscribe|book|reserve|rent|bid|sell|trade|transfer|withdraw|delete|remove|erase|discard|trash|bin|destroy|deactivate|reset|revoke|authori[sz]e|allow|grant|approve|accept|agree|consent|connect|permit|confirm|sign|apply now|make (?:public|private|admin|owner)|cancel (?:my |the |your )?(?:subscription|order|booking|plan|membership|account)|close (?:my |the |your )?account|merge|deploy",
		de: "senden|absenden|abschicken|verschicken|einreichen|übermitteln|posten|veröffentlichen|antworten|kommentieren|teilen|einladen|kaufen|bestellen|(?:kosten|zahlungs)pflichtig|bezahlen|zahlen|zur kasse|spenden|abonnieren|buchen|reservieren|mieten|bieten|überweisen|verkaufen|löschen|entfernen|verwerfen|papierkorb|kündigen|stornieren|zurücksetzen|deaktivieren|widerrufen|autorisieren|zulassen|erlauben|genehmigen|freigeben|akzeptieren|annehmen|zustimmen|einwilligen|verbinden|bestätigen|unterschreiben|beantragen",
		es: "enviar|publicar|responder|comentar|compartir|invitar|comprar|pedir|pagar|(?:realizar|tramitar|finalizar) (?:el |la )?(?:pedido|compra)|donar|suscribir(?:se|me)?|reservar|alquilar|pujar|transferir|vender|eliminar|borrar|quitar|papelera|restablecer|desactivar|revocar|autorizar|permitir|conceder|aprobar|aceptar|conectar|confirmar|firmar|cancelar (?:la |el |mi )?(?:suscripción|pedido|reserva|cuenta)",
		fr: "envoyer|soumettre|publier|poster|répondre|commenter|partager|inviter|acheter|commander|payer|régler|passer (?:la )?commande|valider|donner|s['’]abonner|réserver|louer|enchérir|virer|vendre|supprimer|effacer|retirer|corbeille|résilier|réinitialiser|désactiver|révoquer|autoriser|permettre|accorder|approuver|accepter|consentir|connecter|confirmer|signer|annuler (?:la |le |ma |mon |l['’])?(?:abonnement|commande|réservation)",
		pl: "wyślij|prześlij|opublikuj|publikuj|odpowiedz|skomentuj|udostępnij|zaproś|kup|kup teraz|kupuję|zamów|zamawiam|zapłać|płacę|przejdź do kasy|wesprzyj|subskrybuj|zarezerwuj|wynajmij|licytuj|przelej|sprzedaj|usuń|skasuj|odrzuć|kosz|zrezygnuj|zresetuj|dezaktywuj|cofnij dostęp|autoryzuj|zezwól|zezwalam|pozwól|zatwierdź|zaakceptuj|akceptuję|zgadzam się|połącz|potwierdź|potwierdzam|podpisz",
		pt: "enviar|publicar|postar|responder|comentar|compartilhar|partilhar|convidar|comprar|pedir|pagar|(?:fazer|finalizar) (?:o |a )?(?:pedido|compra)|doar|assinar|reservar|alugar|transferir|vender|excluir|apagar|eliminar|remover|lixeira|redefinir|desativar|revogar|autorizar|permitir|conceder|aprovar|aceitar|conectar|confirmar|cancelar (?:a |o |minha )?(?:assinatura|pedido|reserva|conta)",
	};
	return new RegExp(
		`(?<![\\p{L}\\p{N}])(?:${Object.values(words).join("|")})(?![\\p{L}\\p{N}])`,
		"iu",
	).test(text.normalize("NFC").replace(/\s+/g, " "));
}

/**
 * Judges a step on one element. Null when nothing speaks for a question.
 * Where it cannot tell, it asks.
 */
export function findRisk(
	node: Element,
	step:
		| { how: "press" }
		| { how: "key"; key: string }
		| { how: "submit"; submitter: Element | null }
		| { how: "drop"; text: string }
		| { how: "choose"; option: string },
	says: typeof saysRisk,
	/** The tedi says so itself, which can only add a question. */
	declared = false,
): RiskyStep | null {
	const BUTTON =
		"button,summary,input[type=button],input[type=submit],input[type=image],input[type=reset],[role=button],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=switch],[role=option]";
	const SUBMIT =
		"button:not([type]),button[type=submit],input[type=submit],input[type=image]";
	const plain = (text: string | null | undefined) =>
		(text ?? "").replace(/\s+/g, " ").trim();
	const byId = (item: Element, attribute: string) =>
		(item.getAttribute(attribute) ?? "")
			.split(/\s+/)
			.map(
				(id) =>
					id &&
					(item.getRootNode() as Document | ShadowRoot).getElementById?.(id)
						?.textContent,
			)
			.join(" ");
	/** What it holds is a draft, a whole form or the page, and not its name. */
	const isText = (item: Element) =>
		item === document.body ||
		item === document.documentElement ||
		item.matches("form,input,textarea,select,[role=textbox]") ||
		(item instanceof HTMLElement && item.isContentEditable);
	/** The names of the pictures in it. */
	const drawn = (item: Element) =>
		Array.from(
			item.querySelectorAll("img[alt],[aria-label],svg title"),
			(inner) =>
				inner.getAttribute("alt") ??
				inner.getAttribute("aria-label") ??
				inner.textContent,
		);
	/** Everything that names it, what the person sees first. */
	function names(item: Element) {
		const button =
			item instanceof HTMLInputElement &&
			/^(button|submit|image|reset)$/.test(item.type);
		return [
			button ? item.value : isText(item) ? "" : (item as HTMLElement).innerText,
			item.getAttribute("aria-label"),
			byId(item, "aria-labelledby"),
			...("labels" in item
				? Array.from(
						(item as HTMLInputElement).labels ?? [],
						(label) => label.textContent,
					)
				: []),
			item.getAttribute("placeholder"),
			item.getAttribute("title"),
			item.getAttribute("alt"),
			...(isText(item) ? [] : drawn(item)),
			button && item.type === "submit" && !item.value ? "Submit" : "",
		]
			.map((text) => plain(text).slice(0, 200))
			.filter(Boolean);
	}
	/** Words the site's own code uses for it, for a button with only an icon. */
	const hints = (item: Element) =>
		["id", "class", "name", "data-testid", "data-action", "data-method"]
			.map((attribute) => item.getAttribute(attribute))
			.join(" ")
			.replace(/([a-z])([A-Z])/g, "$1 $2")
			.replace(/[_\W]+/g, " ");
	const nameOf = (item: Element) =>
		names(item)[0] ??
		(item.matches(BUTTON)
			? "a button without a name"
			: item.matches("input,textarea,select,[role=textbox]")
				? "a field without a name"
				: "this page");
	/** Looking something up sends nothing the person would want to confirm. */
	const looksUp = (form: Element) =>
		form.matches("[role=search],form[method=dialog]") ||
		Boolean(form.closest("[role=search]")) ||
		Boolean(
			form.querySelector(
				"input[type=search],[role=searchbox],input[name=q],input[name=query],input[name=search]",
			),
		);
	function formRisk(form: HTMLFormElement, submitter: Element | null) {
		const button =
			submitter ??
			Array.from(form.elements).find((item) => item.matches(SUBMIT)) ??
			null;
		const label = button ? names(button).join(" ") : "";
		const text = button ? nameOf(button) : (names(form)[0] ?? "this form");
		if (says(label)) return text;
		// Said outright, this only reads; left out, a script does the sending.
		const reads = form.getAttribute("method")?.toLowerCase() === "get";
		return looksUp(form) || reads ? null : text;
	}
	function pressRisk(item: Element): string | null {
		// A click on something inside a button presses that button.
		const control = item.closest(`${BUTTON},a[href],input,select`) ?? item;
		const said = [...new Set([...names(item), ...names(control)])];
		const text = said[0] ?? nameOf(control);
		if (
			control.matches(
				"a[href]:not([role=button],[href^='#'],[href^='javascript:' i])",
			)
		) {
			// A link opens a page, where the last button asks. One with a few plain
			// words such as “Delete post” can act by itself.
			const acts = said.some((one) => one.split(" ").length <= 3 && says(one));
			const method = control.getAttribute("data-method");
			return acts || (method && !/^get$/i.test(method)) ? text : null;
		}
		const button = control.matches(BUTTON);
		if (said.some((one) => (button || one.length <= 60) && says(one)))
			return text;
		if (!button) return null;
		if (!said.length) return nameOf(control);
		if (control.matches(SUBMIT)) {
			const { form } = control as HTMLButtonElement;
			if (form) return formRisk(form, control);
		}
		// “OK” under “Delete this post?”
		const dialog = control.closest("dialog,[role=dialog],[role=alertdialog]");
		const goesOn =
			/^(ok(ay)?|yes|continue|proceed|next|done|ja|weiter|fertig|sí|si|continuar|siguiente|listo|oui|continuer|suivant|terminer|tak|dalej|kontynuuj|gotowe|sim|avançar|concluir|got it|save|speichern|guardar|enregistrer|zapisz|salvar)\b/iu;
		return dialog &&
			said.some((one) => goesOn.test(one)) &&
			says(plain((dialog as HTMLElement).innerText).slice(0, 1000))
			? text
			: null;
	}

	if (step.how === "press") {
		const text = pressRisk(node) ?? (declared ? nameOf(node) : null);
		return text === null ? null : { how: "press", text };
	}
	if (step.how === "submit") {
		if (!(node instanceof HTMLFormElement)) return null;
		const text = formRisk(node, step.submitter);
		return text === null ? null : { how: "submit", text };
	}
	if (step.how === "choose") {
		const label = nameOf(node);
		// The person's role in a list changes who may do what.
		const access =
			/\b(role|access|permission|visibility|audience|rolle|zugriff|berechtigung|sichtbarkeit|rol|acceso|permiso|visibilidad|rôle|accès|autorisation|visibilité|rola|dostęp|uprawnieni\w*|widoczność|função|acesso|permissão|visibilidade)/iu;
		return says(step.option) || says(label) || access.test(label)
			? { how: "choose", text: step.option, onto: label }
			: null;
	}
	if (step.how === "drop") {
		const near: string[] = [];
		let place: Element | null = node;
		for (let depth = 0; place && depth < 3; depth++) {
			near.push(
				...names(place).filter((one) => one.length <= 60),
				hints(place),
			);
			place = place.parentElement;
		}
		return declared || says(near.join(" · "))
			? { how: "drop", text: step.text, onto: nameOf(node) }
			: null;
	}

	const { key } = step;
	const bare = key.replace(/^(?:(?:Alt|Control|Meta|Shift)\+)+(?=.)/, "");
	const held = key.slice(0, key.length - bare.length);
	const onControl =
		node !== document.body &&
		node.matches(`${BUTTON},a[href],input[type=checkbox],input[type=radio]`);
	const editable =
		(node instanceof HTMLElement && node.isContentEditable) ||
		node.matches("textarea,[role=textbox]") ||
		(node instanceof HTMLInputElement && !onControl);
	const asks = (text: string) => ({ how: "key" as const, text, key });
	if (declared) return asks(nameOf(node));
	if (bare === "Enter" || (bare === "Space" && onControl)) {
		// Shift and Enter starts a new line.
		if (editable && held === "Shift+") return null;
		if (onControl) {
			const text = pressRisk(node);
			return text === null ? null : asks(text);
		}
		if (node.matches("[type=search],[role=searchbox],[role=combobox]"))
			return null;
		const form = node.closest("form");
		if (form && node instanceof HTMLInputElement) {
			const text = formRisk(form, null);
			return text === null ? null : asks(text);
		}
		if (form && looksUp(form)) return null;
		// In a chat or comment box Enter often sends.
		return editable || held ? asks(nameOf(node)) : null;
	}
	if (editable) return null;
	// Outside a field a key can be the site's own shortcut, such as # for delete.
	return /^(Delete|Backspace)$/.test(bare) ||
		([...bare].length === 1 && !/^(Meta|Control)\+[abfiuz]$/i.test(key))
		? asks(nameOf(node))
		: null;
}
