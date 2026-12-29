/**
 * The look of the Desktop browser tab: the toolbar, the banners under it and
 * the screens that stand in for a page. Colours, sizes and type are those of
 * the Tedix OS side panel around it, in light and dark.
 */
import { computer } from "./computer";

/** The height of the OS side panel's header row. */
export const TOOLBAR_HEIGHT = 44;
/** One banner row under the toolbar: sharing, device size or find. */
export const ROW_HEIGHT = 36;
/** The same row on a narrow tab, where the text stands above its buttons. */
export const NARROW_ROW_HEIGHT = 68;
/** The status line wraps to at most three lines, so its next step stays readable. */
export const statusHeight = (message: string, width: number) =>
	12 +
	16 * Math.min(3, Math.ceil((message.length * 6.4) / Math.max(1, width - 20)));
/** A question about one step of a tedi, and why it is asked. */
export const CONFIRM_HEIGHT = 56;
/** Below this the toolbar moves secondary controls into the menu. */
export const NARROW_WIDTH = 340;

const svg = (body: string, size = 16) =>
	`<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

const globe =
	'<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9S14.5 18.5 12 21c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3z"/>';

export const icons = {
	star: svg(
		'<path d="m12 3 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3-4.6-4.5 6.3-.9Z"/>',
	),
	edit: svg('<path d="m4 16 12-12a2.8 2.8 0 0 1 4 4L8 20l-5 1zM14 6l4 4"/>'),
	camera: svg(
		'<path d="M3 7h4l2-3h6l2 3h4v13H3z"/><circle cx="12" cy="13" r="3"/>',
	),
	back: svg('<path d="M19 12H5M11 6l-6 6 6 6"/>'),
	forward: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
	reload: svg('<path d="M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7"/>'),
	stop: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
	close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
	ask: svg(
		'<path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H4l1.8-3.2A7.5 7.5 0 1 1 20 11.5zM12.5 8.5v6M9.5 11.5h6"/>',
	),
	download: svg('<path d="M12 4v11M7 11l5 5 5-5"/><path d="M5 20h14"/>', 14),
	more: svg(
		'<circle cx="12" cy="5" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="12" cy="19" r="1.2"/>',
	),
	lock: svg(
		'<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
		13,
	),
	globe: svg(globe, 13),
	globeLarge: svg(globe, 20),
	bot: svg(
		'<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 4v4M9 13v1M15 13v1"/>',
		14,
	),
	external: svg(
		'<path d="M14 5h5v5M19 5l-8 8M19 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h4"/>',
		14,
	),
	float: svg(
		'<rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="11" width="6" height="5" rx="1"/>',
	),
	up: svg('<path d="m6 15 6-6 6 6"/>'),
	down: svg('<path d="m6 9 6 6 6-6"/>'),
	chevron: svg('<path d="m6 9 6 6 6-6"/>', 12),
	rotate: svg(
		'<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M3 9v-3l3 0M21 15v3h-3"/>',
	),
	dock: svg(
		'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/>',
	),
	resize: svg('<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>'),
	minimize: svg('<path d="M5 12h14"/>'),
	unreachable:
		'<svg aria-hidden="true" width="44" height="44" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M16 12h32v40H16z"/><path d="M22 22h20M22 30h14M22 38h18" stroke-linecap="round"/><path d="M52 8 12 56" stroke-linecap="round"/></svg>',
};

/** Matches the OS palette in `apps/os/src/styles.css`. */
export const chromeStyles = `
*{box-sizing:border-box}
:root{--bg:#fbfbfb;--fg:#171717;--muted:#606060;--tint:#f0f0f0;--line:#e5e5e5;--surface:#fff;--primary:#7c3aed;--on-primary:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#030303;--fg:#f5f5f5;--muted:#b0b0b0;--tint:#262626;--line:#2e2e2e;--surface:#0f0f0f;--primary:#a68bff;--on-primary:#030303}}
html,body{height:100%}
body{margin:0;display:flex;flex-direction:column;overflow:hidden;background:var(--bg);color:var(--fg);font:13px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;-webkit-font-smoothing:antialiased;user-select:none}
body.device{background:var(--tint)}
header,.row,#status{flex:none;background:var(--bg);border-bottom:1px solid var(--line)}
header,.row{display:flex;align-items:center;gap:4px;padding:0 8px}
header{position:relative;height:${TOOLBAR_HEIGHT}px;-webkit-app-region:drag}
body.docked header{-webkit-app-region:no-drag}
.row{height:${ROW_HEIGHT}px}
form{margin:0}
form,button,a,input,summary{-webkit-app-region:no-drag}
button,a.icon,a.action,a.pick{display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:none;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;text-decoration:none;cursor:default;padding:0}
button.icon,a.icon{width:28px;height:28px}
button:hover:enabled,a.icon:hover,a.pick:hover{background:var(--tint)}
button:disabled{opacity:.4}
a.action{height:26px;padding:0 10px;border:1px solid var(--line);background:var(--surface);font-size:12px;font-weight:500;white-space:nowrap}
a.action:hover{background:var(--tint)}
a.action.recording,a.action.recording:hover{border-color:#c62828;background:#c62828;color:#fff}
a.pick{height:26px;padding:0 6px;font-size:12px;white-space:nowrap}
:focus-visible{outline:2px solid var(--primary);outline-offset:1px}
[hidden]{display:none!important}
body.docked .floating{display:none}
body:not(.docked) .docked-only{display:none}
/* The mini player over a chat: the page, and who uses it while a tedi does. */
body.mini header,body.mini #device,body.mini #find{display:none}
body:not(.mini) .mini-only{display:none}
@media(max-width:${NARROW_WIDTH - 1}px){.wide{display:none!important}}
#reload .halt,body.loading #reload .again{display:none}
body.loading #reload .halt{display:block}
.address{position:relative;display:flex;align-items:center;flex:1;min-width:0;height:32px;border-radius:999px;background:var(--tint);padding:0 12px}
.address:has(input:focus){outline:2px solid var(--primary);outline-offset:-1px;background:var(--surface)}
.address input{width:100%;min-width:0;border:0;background:transparent;color:inherit;font:inherit;outline:0;padding:0;user-select:text}
.address input::placeholder{color:var(--muted)}
.address input::-webkit-calendar-picker-indicator{display:none!important}
.site{position:absolute;left:4px;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:999px;color:var(--muted);cursor:default}
.site:hover{background:var(--line)}
.site span{display:inline-flex}
.site.answered::after{content:"";position:absolute;right:2px;bottom:2px;width:6px;height:6px;border-radius:999px;background:var(--primary)}
.address:has(input:focus) .site{display:none}
.host{position:absolute;inset:0 32px 0 30px;display:flex;align-items:center;gap:6px;pointer-events:none;min-width:0}
.host span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#certificate-warning{flex:none;font-size:11px}
.address.shown input{color:transparent}
.address.shown:has(input:focus) input{color:inherit}
.address:has(input:focus) .host{display:none}
.pill{flex:none;border-radius:999px;border:1px solid var(--line);background:var(--surface);padding:1px 8px;font-size:11px;font-weight:500;white-space:nowrap}
.address .pill{position:absolute;right:4px}
.address a.icon{position:absolute;right:2px;width:28px;height:28px;border-radius:999px;opacity:0}
.address.shown:hover a.icon,.address a.icon:focus-visible{opacity:1}
.address:has(input:focus) #external{display:none}
#bookmark{opacity:1}
#bookmark[aria-pressed=true]{color:var(--primary)}
#bookmark[aria-pressed=true] svg{fill:currentColor}
.address:has(#bookmark:not([hidden])) #external{right:30px}
.address:has(#bookmark:not([hidden])):hover .host{right:58px}
.address:has(#bookmark:not([hidden])) .pill{right:32px}
.address:has(#bookmark:not([hidden])) input{padding-right:20px}
#progress{position:absolute;left:0;bottom:-1px;height:2px;width:100%;background:var(--primary);transform-origin:left;transform:scaleX(0);opacity:0;pointer-events:none;border-radius:0 2px 2px 0}
body.loading #progress{opacity:1;animation:load 8s cubic-bezier(.1,.7,.3,1) forwards}
@keyframes load{from{transform:scaleX(.05)}to{transform:scaleX(.9)}}
@media(prefers-reduced-motion:reduce){body.loading #progress{animation:none;transform:scaleX(.6)}}
.banner-icon{display:inline-flex;flex:none;color:var(--muted)}
.banner-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-size:12px}
#offer{min-width:0;flex:0 1 auto;height:26px}
#offer span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
#share.on .banner-icon{color:var(--primary)}
#share.human .banner-text{color:var(--fg);font-weight:500}
#share.human #control{background:var(--primary);border-color:var(--primary);color:var(--on-primary)}
.row a.action.primary{background:var(--primary);border-color:var(--primary);color:var(--on-primary)}
#download-text,#ask-site-text{color:var(--fg);white-space:normal;line-height:15px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow-wrap:anywhere}
#confirm{height:${CONFIRM_HEIGHT}px}
#confirm .banner-icon{color:var(--primary)}
#confirm b,#confirm small{overflow:hidden;text-overflow:ellipsis}
#confirm b{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;white-space:normal;overflow-wrap:anywhere;color:var(--fg);font-weight:500;line-height:15px}
#confirm small{display:block;font-size:11px;line-height:14px}
.short{display:none}
@media(max-width:479px){.long{display:none}.short{display:inline}
#ask-site{height:${NARROW_ROW_HEIGHT}px;flex-wrap:wrap;align-content:center;justify-content:flex-end}
#ask-site-text{flex-basis:100%}}
#device-name{min-width:0}
#device-size{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums}
#find .address{height:28px}
#count{min-width:3.5em;text-align:center;color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums}
#status{max-height:60px;padding:6px 10px 5px;font-size:12px;line-height:16px;color:var(--muted);overflow:hidden;overflow-wrap:anywhere}
main{flex:1;min-height:0;overflow:auto;display:flex;user-select:text}
#tab-question p{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}
#tab-question-fields{display:grid;gap:8px;margin:8px 0;text-align:left}
#tab-question-fields label{display:grid;gap:4px}
#tab-question-fields input{width:100%;padding:4px;font:inherit;color:inherit;background:var(--surface);border:1px solid var(--line);border-radius:4px}
#tab-question button{height:26px;padding:0 10px;background:var(--primary);color:var(--on-primary)}
#annotation{flex-direction:column;user-select:none;overflow:hidden}
#annotation .row{justify-content:flex-end}
#annotation-paper{position:relative;flex:1;min-height:0;margin:8px}
#annotation-paper canvas{position:absolute;inset:0;margin:auto;max-width:100%;max-height:100%;cursor:crosshair;touch-action:none}
#annotation button{height:26px;padding:0 10px}
.screen{width:100%;margin:auto;display:flex;flex-direction:column;align-items:center;gap:8px;max-width:360px;padding:24px;text-align:center}
.screen .media{display:grid;place-items:center;width:40px;height:40px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--muted);margin-bottom:4px}
.screen h1{margin:0;font-size:15px;font-weight:600}
.screen p{margin:0;color:var(--muted);font-size:13px;line-height:1.5}
.recents{align-self:stretch;margin:8px 0 0;padding:0;list-style:none;text-align:left}
.recents{min-width:0}
#bookmarks .icon{opacity:1;color:var(--muted)}
#bookmarks form{display:grid;gap:6px;padding:8px;flex:1;min-width:0}
#bookmarks input{width:100%;padding:6px;border-radius:6px;background:var(--surface);color:inherit;font:inherit;border:1px solid var(--line)}
#bookmarks form button{padding:5px 10px}
#bookmarks button[type=submit]{color:var(--on-primary);background:var(--primary)}
.recents h2{margin:0 0 4px;padding:0 8px;font-size:12px;font-weight:500;color:var(--muted)}
.recents li{display:flex;align-items:center;border-radius:6px}
.recents li:hover,.recents li:focus-within{background:var(--tint)}
.recents a.address-link{display:flex;flex-direction:column;flex:1;min-width:0;padding:6px 8px;border-radius:6px;color:inherit;text-decoration:none;cursor:default}
.recents b,.recents small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.recents b{font-weight:500}
.recents small{font-size:12px;color:var(--muted)}
.recents li .icon{opacity:0;margin-right:4px}
.recents li:hover .icon,.recents li .icon:focus-visible{opacity:1}
.error{width:100%;max-width:520px;margin:0 auto;padding:40px 24px 24px;display:flex;flex-direction:column;min-height:100%}
.error svg{color:var(--muted);margin-bottom:20px;flex:none}
.error h1{margin:0 0 8px;font-size:20px;font-weight:600}
.error p{margin:0;color:var(--muted);line-height:1.5;overflow-wrap:anywhere}
.error b{color:var(--fg)}
.error code{margin-top:24px;font:11px "SF Mono",Menlo,monospace;color:var(--muted);text-transform:uppercase}
.error .foot{display:flex;justify-content:space-between;align-items:flex-end;gap:8px;margin-top:auto;padding-top:24px}
.error .foot .action{height:30px;padding:0 14px}
.error .foot .primary{background:var(--fg);border-color:var(--fg);color:var(--bg)}
.error summary{display:inline-flex;align-items:center;list-style:none;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--fg);font-size:12px;font-weight:500;cursor:default}
.error summary::-webkit-details-marker{display:none}
.error summary:hover{background:var(--tint)}
.error ul{margin:8px 0 0;padding-left:18px;color:var(--muted)}
.error li{margin:4px 0}
`;

/** Why a page did not load, in everyday words. */
export function loadFailure(description: string) {
	const reasons: [RegExp, string][] = [
		[/NAME_NOT_RESOLVED/, "no site was found at this address"],
		[/CONNECTION_REFUSED/, "the server refused the connection"],
		[
			/INTERNET_DISCONNECTED/,
			`this ${computer} is not connected to the internet`,
		],
		[/CERT|SSL/, "the site's certificate could not be trusted"],
		[/TIMED_OUT/, "the server took too long to answer"],
		[/CONNECTION|ADDRESS_UNREACHABLE/, "the connection to the server failed"],
	];
	return (
		reasons.find(([pattern]) => pattern.test(description))?.[1] ??
		"the page did not load"
	);
}
