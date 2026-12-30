/**
 * Checks the real Control Mac of any build, with real clicks and keys. Run it
 * on a test Mac, not on one somebody is using:
 *
 *   bun scripts/check-control-mac.ts
 *
 * For a Mac without bun: bun build --compile scripts/check-control-mac.ts
 *
 * It opens a page with targets and answers as an Ollama model that knows where
 * they are. Then open Control Mac, choose the model "check:1" and the display
 * with the page, type "Run the check" and allow every step. Each step has to
 * work the first time. Quit Ollama before, and start Tedix before this.
 * By hand: Control Mac also has to show over a full-screen app.
 */
const PAGE = `<!doctype html><title>Control Mac check</title>
<style>body{margin:0;font:18px system-ui;background:#fff;user-select:none}
button,input,canvas{position:absolute;height:48px;box-sizing:border-box}
</style>
<button id="alpha" style="left:60px;top:90px;width:150px">Alpha</button>
<button id="beta" style="left:330px;top:90px;width:150px">Beta</button>
<input id="field" style="left:60px;top:250px;width:220px">
<input id="slider" type="range" min="0" max="100" value="0" style="left:330px;top:250px;width:220px">
<canvas id="track" width="560" height="60" style="left:40px;top:170px;height:60px;background:#dde"></canvas>
<script>
let ball = 0;
const g = track.getContext("2d");
setInterval(() => {
	ball = 280 + Math.sin(Date.now() / 1100) * 220;
	g.clearRect(0, 0, 560, 60);
	g.fillStyle = "#933";
	g.fillRect(ball - 18, 12, 36, 36);
	g.fillStyle = "#fff";
	g.fillRect(ball - 6, 24, 12, 12);
}, 16);
const place = (x, y) => [
	((screenX + x - (screen.left ?? screen.availLeft ?? 0)) / screen.width) * 1000,
	((screenY + outerHeight - innerHeight + y - (screen.top ?? 0)) / screen.height) * 1000,
].map(Math.round);
const middle = (it) => {
	const r = it.getBoundingClientRect();
	return place(r.x + r.width / 2, r.y + r.height / 2);
};
const send = (body) => fetch("/page", { method: "POST", body: JSON.stringify(body) });
setInterval(() => {
	const s = slider.getBoundingClientRect();
	send({
		at: {
			alpha: middle(alpha), beta: middle(beta), field: middle(field),
			ball: place(40 + ball, 200),
			from: place(s.x + 10, s.y + 24), to: place(s.right - 30, s.y + 24),
		},
	});
}, 40);
for (const type of ["mousedown", "mouseup", "click", "dblclick", "contextmenu", "keydown", "keyup", "input"])
	addEventListener(type, (e) => {
		if (type === "contextmenu") e.preventDefault();
		send({
			event: {
				type, id: e.target.id, key: e.key, shift: e.shiftKey, meta: e.metaKey,
				repeat: e.repeat, value: e.target.value, time: Date.now(),
				off: e.clientX === undefined ? 0 : Math.round(e.clientX - 40 - ball),
			},
		});
	}, true);
</script>`;

interface Seen {
	type: string;
	id: string;
	key?: string;
	shift?: boolean;
	meta?: boolean;
	repeat?: boolean;
	value?: string;
	time: number;
	off: number;
}
let places: Record<string, [number, number]> = {};
const PICTURE_MS = 40;
const balls: { place: [number, number]; time: number }[] = [];
let seen: Seen[] = [];
const has = (type: string, id: string, more: Partial<Seen> = {}) =>
	seen.find(
		(one) =>
			one.type === type &&
			one.id === id &&
			Object.entries(more).every(([k, v]) => one[k as keyof Seen] === v),
	);
/** How long it was down, if it was let go. */
const lasted = (down?: Seen, up?: Seen) =>
	down && up ? up.time - down.time : 0;
const click = (id: string, text = "", action = "click") => ({
	action,
	at: id,
	text,
});

const steps: {
	name: string;
	step: {
		action: string;
		at?: string;
		to?: string;
		text?: string;
		x2?: number;
	};
	/** Undefined when it worked, else what was wrong. */
	wrong: () => string | false | undefined;
}[] = [
	{
		name: "click",
		step: click("alpha"),
		wrong: () => !has("click", "alpha") && "no click",
	},
	{
		name: "double click",
		step: click("beta", "", "double_click"),
		wrong: () => !has("dblclick", "beta") && "no double click",
	},
	{
		name: "right click",
		step: click("alpha", "", "right_click"),
		wrong: () => !has("contextmenu", "alpha") && "no right click",
	},
	{
		name: "shift and click",
		step: click("beta", "shift"),
		wrong: () => !has("click", "beta", { shift: true }) && "without shift",
	},
	{
		name: "shift is up again",
		step: click("alpha"),
		wrong: () => !has("click", "alpha", { shift: false }) && "still down",
	},
	{
		name: "press and hold",
		step: { action: "hold", at: "alpha", x2: 1500 },
		wrong: () => {
			const time = lasted(has("mousedown", "alpha"), has("mouseup", "alpha"));
			return Math.abs(time - 1500) > 300 && `down for ${time} ms`;
		},
	},
	{
		name: "drag",
		step: { action: "drag", at: "from", to: "to" },
		wrong: () => {
			const value = Number(seen.findLast((e) => e.type === "input")?.value);
			return !(value > 60) && `the slider is at ${value}`;
		},
	},
	{
		name: "click a moving target",
		step: click("ball"),
		wrong: () => {
			const hit = has("click", "track");
			return !hit
				? "no click"
				: Math.abs(hit.off) > 18 && `${hit.off} points beside it`;
		},
	},
	{
		name: "click a field",
		step: click("field"),
		wrong: () => !has("click", "field") && "no click",
	},
	{
		name: "type",
		step: { action: "type", text: "Grüße 你好" },
		wrong: () => {
			const value = seen.findLast((e) => e.type === "input")?.value;
			return value !== "Grüße 你好" && `the field says ${value}`;
		},
	},
	{
		name: "hold a key",
		step: { action: "hold", text: "left", x2: 1000 },
		wrong: () => {
			const time = lasted(
				has("keydown", "field", { key: "ArrowLeft" }),
				has("keyup", "field", { key: "ArrowLeft" }),
			);
			return (
				(Math.abs(time - 1000) > 300 && `down for ${time} ms`) ||
				(!has("keydown", "field", { repeat: true }) && "it does not repeat")
			);
		},
	},
	{
		name: "shortcut",
		step: { action: "press", text: "cmd+a" },
		wrong: () =>
			!has("keydown", "field", { key: "a", meta: true }) && "not pressed",
	},
	{
		name: "type over it",
		step: { action: "type", text: "Neu" },
		wrong: () => {
			const value = seen.findLast((e) => e.type === "input")?.value;
			return value !== "Neu" && `the field says ${value}`;
		},
	},
	{
		name: "leave the field",
		step: click("alpha"),
		wrong: () => !has("click", "alpha") && "no click",
	},
	{
		name: "type into a field without a click",
		step: { action: "type", at: "field", text: "da" },
		wrong: () => {
			const value = seen.findLast((e) => e.type === "input")?.value;
			return !value?.includes("da") && `the field says ${value}`;
		},
	},
];

/** The apps with a Dock dot and a menu bar. */
const normalApps = () =>
	[
		...Bun.spawnSync(["lsappinfo", "list"])
			.stdout.toString()
			.matchAll(/^ *\d+\) "(.+?)" ASN:[^]*?type="(\w+)"/gm),
	].flatMap(([, name, type]) => (type === "Foreground" ? [name!] : []));
const before = normalApps();

let at = -1;
let tries = 0;
let failed = 0;
function result() {
	const { name, wrong } = steps[at]!;
	const problem = wrong();
	if (problem && tries < 3) return false;
	const good = !problem && tries === 1;
	if (!good) failed++;
	console.log(
		`${good ? "ok  " : "FAIL"} ${name}${problem ? ": " + problem : tries > 1 ? `: only after ${tries} tries` : ""}`,
	);
	return true;
}
function next() {
	if (at < 0 || (at < steps.length && result())) {
		at++;
		tries = 0;
	}
	if (at >= steps.length) {
		const now = normalApps();
		const lost = before.filter((name) => !now.includes(name));
		if (lost.length) failed++;
		console.log(
			lost.length
				? `FAIL ${lost.join(", ")} lost the Dock dot and menu bar`
				: "ok   Dock and menu bar",
		);
		console.log(
			failed ? `${failed} of ${steps.length + 1} failed` : "All passed",
		);
		setTimeout(() => process.exit(failed ? 1 : 0), 1000);
		return { action: "done", text: failed ? "Some failed" : "All passed" };
	}
	tries++;
	seen = [];
	const { step } = steps[at]!;
	const [x, y] = step.at ? places[step.at]! : [0, 0];
	const [x2, y2] = step.to ? places[step.to]! : [step.x2 ?? 0, 0];
	return { action: step.action, x, y, x2, y2, text: step.text ?? "" };
}

const server = Bun.serve({
	port: 11434,
	hostname: "127.0.0.1",
	async fetch(request) {
		switch (new URL(request.url).pathname) {
			case "/":
				return new Response(PAGE, {
					headers: { "content-type": "text/html", "cache-control": "no-store" },
				});
			case "/page": {
				const { at, event } = (await request.json()) as {
					at?: typeof places;
					event?: Seen;
				};
				if (at) {
					// The picture that comes with a request is a little older.
					balls.push({ place: at.ball!, time: Date.now() });
					while (balls[1] && balls[1].time < Date.now() - PICTURE_MS)
						balls.shift();
					places = { ...at, ball: balls[0]!.place };
				}
				if (event) seen.push(event);
				return new Response();
			}
			case "/api/version":
				return Response.json({ version: "0.30.0" });
			case "/api/tags":
				return Response.json({ models: [{ name: "check:1" }] });
			case "/api/show":
				return Response.json({ capabilities: ["completion", "vision"] });
			case "/api/chat": {
				const step = {
					routineEdit: false,
					...{ x: 0, y: 0, x2: 0, y2: 0 },
					...next(),
				};
				// A real model needs a moment too, and the target moves on.
				await Bun.sleep(700);
				return Response.json({
					message: { role: "assistant", content: JSON.stringify(step) },
					done: true,
					done_reason: "stop",
				});
			}
			default:
				return new Response("", { status: 404 });
		}
	},
});
console.log(`Targets: ${server.url}`);
if (!process.argv.includes("--no-open")) Bun.spawn(["open", server.url.href]);
