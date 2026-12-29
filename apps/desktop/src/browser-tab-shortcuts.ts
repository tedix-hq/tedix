type TabCommand =
	| "new"
	| "close"
	| "next"
	| "previous"
	| "address"
	| "reload"
	| "hardReload"
	| "back"
	| "forward"
	| "find"
	| "zoomIn"
	| "zoomOut"
	| "zoomReset"
	| "print"
	| number;

export function tabShortcut(
	input: Electron.Input,
	mac = process.platform === "darwin",
): TabCommand | undefined {
	const { key, code, shift, alt, control, meta } = input;
	if (control && !meta && !alt && key === "Tab")
		return shift ? "previous" : "next";
	const primary = mac ? meta && !control : control && !meta;
	if (!primary) {
		if (!mac && alt && !control && !meta && !shift) {
			if (key === "ArrowLeft") return "back";
			if (key === "ArrowRight") return "forward";
		}
		return;
	}
	if (alt) {
		if (mac && !shift && key === "ArrowRight") return "next";
		if (mac && !shift && key === "ArrowLeft") return "previous";
		return;
	}
	if (key.toLowerCase() === "r") return shift ? "hardReload" : "reload";
	if (key === "+" || key === "=") return "zoomIn";
	if (shift) return;
	if (/^Digit[1-9]$/.test(code)) return Number(code.slice(-1));
	switch (key.toLowerCase()) {
		case "t":
			return "new";
		case "w":
			return "close";
		case "l":
			return "address";
		case "[":
			return "back";
		case "]":
			return "forward";
		case "f":
			return "find";
		case "-":
			return "zoomOut";
		case "0":
			return "zoomReset";
		case "p":
			return "print";
	}
}
