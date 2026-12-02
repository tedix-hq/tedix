import { organizationThemeVariablesForMode } from "@/lib/organization-theme";

/**
 * The look an app inherits from Tedix OS. The app runs in a sandboxed frame
 * that cannot read the OS stylesheet, so the host resolves a fixed list of
 * tokens to plain values and hands them in as CSS variables: once inside the
 * document it sends, and again whenever the person changes light/dark, the
 * organization theme or the motion setting.
 */
export const APP_RUNTIME_THEME_METHOD = "tedix/theme";

/** Where the app document keeps the theme; the host fills and replaces it. */
export const APP_RUNTIME_THEME_STYLE_ID = "tedix-theme";
export const APP_RUNTIME_THEME_PLACEHOLDER = `<style id="${APP_RUNTIME_THEME_STYLE_ID}"></style>`;

/** App-facing variable, and the OS variable it is read from. */
const COLOR_TOKENS = [
	["--tedix-bg", "--background"],
	["--tedix-fg", "--foreground"],
	["--tedix-surface", "--card"],
	["--tedix-surface-subtle", "--color-kumo-recessed"],
	["--tedix-surface-elevated", "--popover"],
	["--tedix-control", "--secondary"],
	["--tedix-muted", "--muted"],
	["--tedix-muted-fg", "--muted-foreground"],
	["--tedix-border", "--border"],
	["--tedix-primary", "--primary"],
	["--tedix-on-primary", "--primary-foreground"],
	["--tedix-info", "--tedix-status-info"],
	["--tedix-danger", "--tedix-status-danger"],
	["--tedix-warning", "--tedix-status-warning"],
	["--tedix-success", "--tedix-status-success"],
	["--tedix-chart-1", "--primary"],
	["--tedix-chart-2", "--tedix-status-info"],
	["--tedix-chart-3", "--tedix-status-success"],
	["--tedix-chart-4", "--tedix-status-warning"],
	["--tedix-chart-5", "--tedix-status-danger"],
	["--tedix-chart-6", "--muted-foreground"],
	["--color-background-primary", "--background"],
	["--color-background-secondary", "--card"],
	["--color-text-primary", "--foreground"],
	["--color-text-secondary", "--muted-foreground"],
	["--color-border-primary", "--border"],
] as const;

const TEXT_TOKENS = [
	["--tedix-font", "--font-sans"],
	["--tedix-font-mono", "--font-mono"],
	["--tedix-radius", "--radius"],
	["--font-sans", "--font-sans"],
	["--font-mono", "--font-mono"],
] as const;

export interface AppRuntimeTheme {
	mode: "light" | "dark";
	reducedMotion: boolean;
	tokens: Record<string, string>;
	fontFaces?: string;
}

/** Keep a value inside its declaration: no block, rule or tag can start. */
function safeValue(value: string): string {
	return value.replace(/[;{}<>\\]/g, "").trim();
}

/** Collect self-contained data: @font-face rules so sandboxed frames render OS typography without network requests. */
function readEmbeddedFontFaces(doc: Document): string {
	const rules: string[] = [];
	for (const sheet of Array.from(doc.styleSheets ?? [])) {
		let cssRules: CSSRuleList;
		try {
			cssRules = sheet.cssRules;
		} catch {
			continue;
		}
		for (const rule of Array.from(cssRules)) {
			if (rule.type !== CSSRule.FONT_FACE_RULE) continue;
			const text = rule.cssText;
			if (
				!/url\(\s*["']?data:font\//i.test(text) ||
				/<\/style|expression\(|javascript:/i.test(text)
			)
				continue;
			rules.push(text);
		}
	}
	return rules.join("");
}

/**
 * Read the look an app frame receives. When `modeOverride` differs from the OS
 * shell's current mode, tokens are resolved inside a temporary scoped element
 * so the Tedix OS shell itself never changes mode.
 */
export function readAppRuntimeTheme(
	root: HTMLElement = document.documentElement,
	modeOverride?: "light" | "dark",
): AppRuntimeTheme {
	const rootMode = root.dataset.mode === "dark" ? "dark" : "light";
	const mode = modeOverride ?? rootMode;
	const scope = mode === rootMode ? root : document.createElement("div");
	if (scope !== root) {
		scope.style.display = "none";
		scope.dataset.theme = root.dataset.theme ?? "tedix";
		scope.dataset.mode = mode;
		if (root.dataset.contrast) scope.dataset.contrast = root.dataset.contrast;
		const tenant = organizationThemeVariablesForMode(mode);
		if (tenant) {
			for (const [property, value] of Object.entries(tenant.variables))
				scope.style.setProperty(property, value);
			scope.style.setProperty("color-scheme", tenant.colorScheme);
		}
		root.append(scope);
	}
	const style = getComputedStyle(scope);
	const tokens: Record<string, string> = {};
	// A probe resolves var(), color-mix() and light-dark() to one plain color.
	const probe = document.createElement("span");
	probe.style.display = "none";
	scope.append(probe);
	for (const [name, source] of COLOR_TOKENS) {
		if (!style.getPropertyValue(source).trim()) continue;
		probe.style.color = "";
		probe.style.color = `var(${source})`;
		const color = safeValue(getComputedStyle(probe).color);
		if (color) tokens[name] = color;
	}
	probe.remove();
	for (const [name, source] of TEXT_TOKENS) {
		const value = safeValue(style.getPropertyValue(source));
		if (value) tokens[name] = value;
	}
	if (scope !== root) scope.remove();
	const fontFaces = root.ownerDocument
		? readEmbeddedFontFaces(root.ownerDocument)
		: "";
	return {
		mode,
		reducedMotion: root.dataset.motion === "reduced",
		tokens,
		...(fontFaces ? { fontFaces } : {}),
	};
}

/** The stylesheet text the app document carries for a theme. */
export function appRuntimeThemeCss(theme: AppRuntimeTheme): string {
	const variables = Object.entries(theme.tokens)
		.map(([name, value]) => `${name}:${safeValue(value)}`)
		.join(";");
	const fonts =
		theme.fontFaces &&
		!/<\/style|expression\(|javascript:/i.test(theme.fontFaces)
			? theme.fontFaces
			: "";
	return (
		`${fonts}:root{color-scheme:${theme.mode};${variables}}` +
		(theme.reducedMotion
			? "*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}"
			: "")
	);
}

/** Put the theme into an app document before it is sent to the frame. */
export function withAppRuntimeTheme(
	html: string,
	theme: AppRuntimeTheme,
): string {
	return html.replace(
		APP_RUNTIME_THEME_PLACEHOLDER,
		`<style id="${APP_RUNTIME_THEME_STYLE_ID}">${appRuntimeThemeCss(theme)}</style>`,
	);
}

/**
 * Call `listener` when the OS look changes. Theme, organization colors and
 * the motion setting are all written to the root element, so one observer
 * covers them; a device light/dark switch is applied the same way.
 */
export function watchAppRuntimeTheme(listener: () => void): () => void {
	let frame = 0;
	const observer = new MutationObserver(() => {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(listener);
	});
	observer.observe(document.documentElement, {
		attributes: true,
		attributeFilter: ["style", "data-mode", "data-theme", "data-motion"],
	});
	return () => {
		cancelAnimationFrame(frame);
		observer.disconnect();
	};
}

/**
 * Runs inside the sandboxed app document so apps styled with `@media
 * (prefers-color-scheme: dark|light)` or `window.matchMedia` follow the host's
 * chosen light/dark mode too, not just the browser's OS setting.
 */
export const APP_RUNTIME_COLOR_SCHEME_SCRIPT = `(function(){
	var originalMedia=new WeakMap();
	var darkQuery=/\\(\\s*prefers-color-scheme\\s*:\\s*dark\\s*\\)/gi;
	var lightQuery=/\\(\\s*prefers-color-scheme\\s*:\\s*light\\s*\\)/gi;
	var onlyDark=/^\\(\\s*prefers-color-scheme\\s*:\\s*dark\\s*\\)$/i;
	var onlyLight=/^\\(\\s*prefers-color-scheme\\s*:\\s*light\\s*\\)$/i;
	var modeListeners=new Set();
	function readInitialMode(){
		var el=document.getElementById(${JSON.stringify(APP_RUNTIME_THEME_STYLE_ID)});
		return el&&/color-scheme\\s*:\\s*dark\\b/i.test(el.textContent||"")?"dark":"light";
	}
	var currentMode=readInitialMode();
	function rewriteMediaText(raw,mode){
		return raw.split(",").map(function(part){
			var trimmed=part.trim();
			if(onlyDark.test(trimmed))return mode==="dark"?"all":"not all";
			if(onlyLight.test(trimmed))return mode==="light"?"all":"not all";
			return part
				.replace(darkQuery,mode==="dark"?"(min-width: 0px)":"(min-width: 9999999px)")
				.replace(lightQuery,mode==="light"?"(min-width: 0px)":"(min-width: 9999999px)");
		}).join(", ");
	}
	function rewriteRules(rules,mode){
		if(!rules)return;
		for(var i=0;i<rules.length;i++){
			var rule=rules[i];
			try{
				if(rule.media&&typeof rule.media.mediaText==="string"){
					var raw=originalMedia.get(rule);
					if(raw===undefined){
						raw=rule.media.mediaText;
						if(darkQuery.test(raw)||lightQuery.test(raw))originalMedia.set(rule,raw);
						darkQuery.lastIndex=0;lightQuery.lastIndex=0;
					}
					var saved=originalMedia.get(rule);
					if(saved!==undefined){
						var next=rewriteMediaText(saved,mode);
						if(rule.media.mediaText!==next)rule.media.mediaText=next;
					}
				}
				if(rule.cssRules)rewriteRules(rule.cssRules,mode);
			}catch(e){}
		}
	}
	function syncSheets(){
		var root=document.documentElement;
		root.dataset.mode=currentMode;
		// Tenant apps may use Tailwind's class-based dark: variant; OS itself keys on data-mode only.
		root.classList.toggle("dark",currentMode==="dark");
		var sheets=document.styleSheets;
		for(var i=0;i<sheets.length;i++){
			try{rewriteRules(sheets[i].cssRules,currentMode);}catch(e){}
		}
	}
	var nativeMatchMedia=window.matchMedia?window.matchMedia.bind(window):null;
	if(nativeMatchMedia){
		window.matchMedia=function(query){
			var q=String(query||"").trim();
			var isDark=onlyDark.test(q),isLight=onlyLight.test(q);
			if(!isDark&&!isLight)return nativeMatchMedia(query);
			var listeners=new Set();
			var mql={
				get media(){return q;},
				get matches(){return isDark?currentMode==="dark":currentMode==="light";},
				onchange:null,
				addEventListener:function(type,fn){if(type==="change"&&typeof fn==="function")listeners.add(fn);},
				removeEventListener:function(type,fn){if(type==="change")listeners.delete(fn);},
				addListener:function(fn){if(typeof fn==="function")listeners.add(fn);},
				removeListener:function(fn){listeners.delete(fn);},
				dispatchEvent:function(){return true;}
			};
			modeListeners.add(function(){
				var ev={matches:mql.matches,media:q};
				if(typeof mql.onchange==="function")try{mql.onchange(ev);}catch(e){}
				listeners.forEach(function(fn){try{fn(ev);}catch(e){}});
			});
			return mql;
		};
	}
	syncSheets();
	new MutationObserver(function(records){
		for(var i=0;i<records.length;i++){
			var added=records[i].addedNodes;
			for(var j=0;j<added.length;j++){
				var node=added[j];
				if(node&&(node.nodeName==="STYLE"||(node.parentNode&&node.parentNode.nodeName==="STYLE"))){syncSheets();return;}
			}
		}
	}).observe(document.documentElement,{childList:true,subtree:true});
	window.addEventListener("message",function(event){
		var data=event.data;
		if(!data||typeof data!=="object"||data.jsonrpc!=="2.0")return;
		if(event.source===window.parent&&data.method===${JSON.stringify(APP_RUNTIME_THEME_METHOD)}&&data.params){
			var next=data.params.mode==="dark"?"dark":data.params.mode==="light"?"light":(/color-scheme\\s*:\\s*dark\\b/i.test(String(data.params.css||""))?"dark":"light");
			var changed=next!==currentMode;
			currentMode=next;
			syncSheets();
			if(changed)modeListeners.forEach(function(fn){fn();});
		}
	});
})();`;
