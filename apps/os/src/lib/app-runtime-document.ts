import {
	APP_RUNTIME_CLIENT_MODULE,
	type AppRuntimeFiles,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { appRuntimeFormattingBootstrap } from "./app-runtime-formatting";
import {
	APP_RUNTIME_COLOR_SCHEME_SCRIPT,
	APP_RUNTIME_THEME_METHOD,
	APP_RUNTIME_THEME_PLACEHOLDER,
	APP_RUNTIME_THEME_STYLE_ID,
} from "./app-runtime-theme";
import {
	APP_RUNTIME_CALL_METHOD,
	APP_RUNTIME_ERROR_METHOD,
	APP_RUNTIME_EXPORT_METHOD,
	APP_RUNTIME_EXPORT_RESULT_METHOD,
	APP_RUNTIME_FOCUS_METHOD,
	APP_RUNTIME_MAX_ERROR_BYTES,
	APP_RUNTIME_MAX_ERROR_REPORTS,
	APP_RUNTIME_LANGUAGE_METHOD,
	APP_RUNTIME_LEAVING_METHOD,
	APP_RUNTIME_NAVIGATE_METHOD,
	APP_RUNTIME_STATE_CHANGED_METHOD,
	APP_RUNTIME_TRANSLATE_TEXT_METHOD,
	APP_RUNTIME_TRANSLATION_METHOD,
	APP_RUNTIME_TRANSLATE_METHOD,
	APP_RUNTIME_DETECT_LANGUAGE_METHOD,
} from "./app-runtime-protocol";

const escapeScript = (source: string) =>
	source.replace(/<\/script/gi, "<\\/script");

/**
 * Translation inside the app document, driven only by the host. It swaps the
 * visible text and placeholders in place with the browser's on-device
 * translator, keeps the app's own nodes (so its handlers and state survive),
 * follows re-renders, and restores the original on request. Elements marked
 * `translate="no"` and texts without letters stay as they are; the app's code
 * and data are never changed, so copies and server calls keep the original.
 */
const APP_RUNTIME_TRANSLATION_SCRIPT = `(function(){
	var post=function(method,params){window.parent.postMessage({jsonrpc:"2.0",method:method,params:params},"*");};
	var status=function(params){post(${JSON.stringify(APP_RUNTIME_TRANSLATION_METHOD)},params);};
	var letters=/\\p{L}/u;
	var t={run:0,target:null,translator:null,glossary:{},pair:null,done:new Map(),pending:new Map(),pairs:new Map(),tracked:new Map()};
	function items(){
		var out=[];
		var walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT,{acceptNode:function(node){
			var parent=node.parentElement;
			return !parent||parent.closest("script,style,noscript,[translate=no]")||!letters.test(node.nodeValue)?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT;
		}});
		for(var node=walker.nextNode();node;node=walker.nextNode())out.push([node,"nodeValue"]);
		document.body.querySelectorAll("input[placeholder],textarea[placeholder]").forEach(function(field){
			if(!field.closest("[translate=no]")&&letters.test(field.placeholder))out.push([field,"placeholder"]);
		});
		return out;
	}
	function write(node,key,original,value){
		t.tracked.set(node,{key:key,original:original,written:value});
		node[key]=value;
	}
	function translate(text){
		var job=t.pending.get(text);
		if(!job){
			job=t.translator.translate(text).then(function(result){t.done.set(text,result);return result;});
			job.catch(function(){t.pending.delete(text);});
			t.pending.set(text,job);
		}
		return job;
	}
	// Swap known texts in at once, then fetch the rest. A text the app changed
	// meanwhile is left for the next pass.
	function pass(){
		var run=t.run;
		if(!t.target)return Promise.resolve();
		t.tracked.forEach(function(seen,node){if(!node.isConnected)t.tracked.delete(node);});
		var jobs=[];
		items().forEach(function(item){
			var node=item[0],key=item[1],value=node[key],seen=t.tracked.get(node);
			if(seen&&seen.written===value)return;
			var parts=/^(\\s*)([\\s\\S]*?)(\\s*)$/.exec(value);
			var known=Object.prototype.hasOwnProperty.call(t.glossary,parts[2])?t.glossary[parts[2]]:t.done.get(parts[2]);
			if(known!==undefined){write(node,key,value,parts[1]+known+parts[3]);return;}
			jobs.push(translate(parts[2]).then(function(result){
				if(run===t.run&&node.isConnected&&node[key]===value)write(node,key,value,parts[1]+result+parts[3]);
			},function(){}));
		});
		return Promise.all(jobs);
	}
	var observer=new MutationObserver(function(){pass();});
	function restore(){
		observer.disconnect();
		t.tracked.forEach(function(seen,node){if(node[seen.key]===seen.written)node[seen.key]=seen.original;});
		t.tracked.clear();
		t.target=null;
	}
	// The browser lets a page fetch or open a translator only from the person's
	// click, and that click lands in the host, never in this frame. A host that
	// opened one says so (params.host) and translates each text for the app.
	var hostSeq=0,hostPending=new Map();
	function hostTranslator(source,target){
		return {translate:function(text){
			return new Promise(function(resolve,reject){
				var id="tedix-translate-"+(++hostSeq);
				hostPending.set(id,{resolve:resolve,reject:reject});
				window.parent.postMessage({jsonrpc:"2.0",id:id,method:${JSON.stringify(APP_RUNTIME_TRANSLATE_TEXT_METHOD)},params:{text:text,source:source,target:target}},"*");
			});
		}};
	}
	function translator(source,target,viaHost){
		var pair=(viaHost?"host:":"")+source+">"+target,job=t.pairs.get(pair);
		if(!job){
			job=viaHost?Promise.resolve(hostTranslator(source,target)):Translator.create({sourceLanguage:source,targetLanguage:target,monitor:function(monitor){
				monitor.addEventListener("downloadprogress",function(event){status({state:"downloading",progress:event.loaded});});
			}});
			job.catch(function(){t.pairs.delete(pair);});
			t.pairs.set(pair,job);
		}
		return job.then(function(created){
			if(t.pair!==pair){t.pair=pair;t.done=new Map();t.pending=new Map();}
			return created;
		});
	}
	function setLanguage(params){
		var run=++t.run;
		restore();
		if(!params.target){status({state:"original"});return;}
		if(!params.host&&typeof Translator==="undefined"){status({state:"unavailable",detail:"no_translator"});return;}
		status({state:"translating",language:params.target});
		translator(String(params.source),String(params.target),params.host===true).then(function(created){
			if(run!==t.run)return;
			var glossary={};
			if(params.glossary&&typeof params.glossary==="object")Object.keys(params.glossary).forEach(function(key){
				if(typeof params.glossary[key]==="string")glossary[key]=params.glossary[key];
			});
			t.target=params.target;t.translator=created;t.glossary=glossary;
			observer.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:["placeholder"]});
			return pass().then(function(){if(run===t.run)status({state:"translated",language:params.target});});
		},function(error){
			if(run===t.run)status({state:"unavailable",detail:error&&error.name||"failed"});
		});
	}
	// An app that is still loading gets a few seconds to show its first text.
	function detect(waited){
		var text=document.body.innerText.trim();
		if(!letters.test(text)&&!waited&&typeof LanguageDetector!=="undefined"){
			var wait=new MutationObserver(function(){if(letters.test(document.body.innerText)){wait.disconnect();clearTimeout(timer);detect(true);}});
			var timer=setTimeout(function(){wait.disconnect();detect(true);},5000);
			wait.observe(document.body,{subtree:true,childList:true,characterData:true});
			return;
		}
		if(typeof LanguageDetector==="undefined"||!letters.test(text)){post(${JSON.stringify(APP_RUNTIME_LANGUAGE_METHOD)},{language:null});return;}
		LanguageDetector.create().then(function(detector){return detector.detect(text.slice(0,2000));}).then(function(results){
			var best=results&&results[0];
			post(${JSON.stringify(APP_RUNTIME_LANGUAGE_METHOD)},{language:best&&best.detectedLanguage!=="und"&&best.confidence>=0.5?best.detectedLanguage:null});
		},function(){post(${JSON.stringify(APP_RUNTIME_LANGUAGE_METHOD)},{language:null});});
	}
	window.addEventListener("message",function(event){
		var data=event.data;
		if(event.source!==window.parent||!data||typeof data!=="object"||data.jsonrpc!=="2.0")return;
		var waiting=typeof data.id==="string"&&hostPending.get(data.id);
		if(waiting){
			hostPending.delete(data.id);
			if(typeof data.result==="string")waiting.resolve(data.result);else waiting.reject(new Error("host_translation"));
			return;
		}
		if(data.method===${JSON.stringify(APP_RUNTIME_TRANSLATE_METHOD)}&&data.params&&typeof data.params==="object")setLanguage(data.params);
		else if(data.method===${JSON.stringify(APP_RUNTIME_DETECT_LANGUAGE_METHOD)})detect(false);
	});
})();`;

/**
 * The document the sandbox runs: a small `tedix` object that turns
 * `tedix.call(method, args)` into a JSON-RPC message for the host, then the
 * app's `client.js` as an inline module. The proxy adds the CSP; the app has
 * no network and no origin of its own.
 *
 * The page also tells the host about its failures: uncaught errors,
 * unhandled promise rejections and `console.error`, each cut to size and
 * only so many per loaded page. The browser counts lines from the top of
 * this document; the page reads its own line once and the builder knows how
 * far below `client.js` starts, so an error names the line of `client.js`.
 */
export function appRuntimeDocument(
	entryCode: string,
	importMapJson: string | null = null,
): string {
	const before = appRuntimeDocumentStart(importMapJson);
	const marker = before.indexOf(CLIENT_LINE_MARKER);
	const linesToClient = before.slice(marker).split("\n").length - 1;
	return `${before.replace(CLIENT_LINE_MARKER, String(linesToClient))}${escapeScript(entryCode)}
</script>
</body>
</html>`;
}

/**
 * The document of an app whose `client.js` stands alone, such as the Doc,
 * Sheet and Slides editors. An app that names other modules gets null: it
 * needs `buildAppRuntimeDocument`, which brings the compiler.
 */
export function standaloneAppRuntimeDocument(
	files: AppRuntimeFiles | Record<string, string>,
): string | null {
	const client = files[APP_RUNTIME_CLIENT_MODULE];
	return client && !namesModules(client) ? appRuntimeDocument(client) : null;
}

/** May also say yes for a quoted example; it never misses an import. */
function namesModules(code: string): boolean {
	return /(?:^|[^"'`\w$])(?:import(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*["'(]|from(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*["'])/.test(
		code,
	);
}

/** Replaced by the number of lines from its own line to the first of `client.js`. */
const CLIENT_LINE_MARKER = "__TEDIX_LINES_TO_CLIENT__";

/** Everything in the app document that comes before `client.js`. */
function appRuntimeDocumentStart(importMapJson: string | null = null): string {
	const importMapTag = importMapJson
		? `<script type="importmap">${importMapJson}</script>\n`
		: "";
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
:root{color-scheme:light dark;font-family:var(--tedix-font,system-ui,sans-serif);font-size:14px;line-height:1.45;accent-color:var(--tedix-primary,auto)}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:transparent;max-width:100%}
body{padding:12px;color:var(--tedix-fg,CanvasText);overflow-wrap:anywhere;overflow-x:hidden}
button{font:inherit}
</style>
${APP_RUNTIME_THEME_PLACEHOLDER}
${importMapTag}</head>
<body>
<div id="app"></div>
<script>
(function(){
	var pending=new Map();var exports=new Map();var navHandlers=new Set();var stateHandlers=new Set();var lastAnchor=null;var seq=0;
	window.addEventListener("message",function(event){
		var data=event.data;
		if(!data||typeof data!=="object"||data.jsonrpc!=="2.0")return;
		if(event.source===window.parent&&data.method===${JSON.stringify(APP_RUNTIME_THEME_METHOD)}&&data.params&&typeof data.params.css==="string"){
			var theme=document.getElementById(${JSON.stringify(APP_RUNTIME_THEME_STYLE_ID)});
			if(theme)theme.textContent=data.params.css;
			return;
		}
		if(event.source===window.parent&&data.method===${JSON.stringify(APP_RUNTIME_NAVIGATE_METHOD)}&&data.params&&typeof data.params.anchor==="string"){
			lastAnchor=data.params.anchor;
			navHandlers.forEach(function(fn){try{fn(lastAnchor);}catch(e){}});
			return;
		}
		if(event.source===window.parent&&data.method===${JSON.stringify(APP_RUNTIME_STATE_CHANGED_METHOD)}){stateChanged();return;}
		// The app is out of sight and about to go: the same moment as a closed page,
		// but its calls are still answered for a while.
		if(event.source===window.parent&&data.method===${JSON.stringify(APP_RUNTIME_LEAVING_METHOD)}){window.dispatchEvent(new Event("pagehide"));return;}
		if(event.source===window.parent&&data.method===${JSON.stringify(APP_RUNTIME_EXPORT_METHOD)}&&data.params){
			var request=data.params;
			var reply=function(text){
				window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(APP_RUNTIME_EXPORT_RESULT_METHOD)},params:{id:request.id,text:text}},"*");
			};
			Promise.resolve().then(function(){
				var handler=exports.get(request.handler);
				if(handler)return handler();
			}).then(function(text){
				var fits=typeof text==="string"&&text.length<=${OS_OUTPUT_CONTENT_MAX_BYTES}&&
					new TextEncoder().encode(text).length<=${OS_OUTPUT_CONTENT_MAX_BYTES};
				reply(fits?text:null);
			},function(){reply(null);});
			return;
		}
		if(data.id===undefined)return;
		var entry=pending.get(data.id);if(!entry)return;pending.delete(data.id);
		if(data.error)entry.reject(Object.assign(new Error(data.error.message||data.error.code),{code:data.error.code,detail:data.error.data}));
		else entry.resolve(data.result);
	});
	// One run at a time per handler: a notice that arrives during a run asks for
	// one more after it. A hidden page waits until the person comes back.
	function stateChanged(){stateHandlers.forEach(runStateHandler);}
	function runStateHandler(entry){
		if(document.hidden)return;
		if(entry.running){entry.again=true;return;}
		entry.running=true;entry.again=false;
		Promise.resolve().then(entry.handler).catch(function(error){console.error(error);}).then(function(){
			entry.running=false;
			if(entry.again&&stateHandlers.has(entry))runStateHandler(entry);
		});
	}
	document.addEventListener("visibilitychange",stateChanged);
	${escapeScript(appRuntimeFormattingBootstrap())}
	window.tedix={
		format:formatters,
		call:function(method,args){
			var id=++seq;
			return new Promise(function(resolve,reject){
				pending.set(id,{resolve:resolve,reject:reject});
				window.parent.postMessage({jsonrpc:"2.0",id:id,method:${JSON.stringify(APP_RUNTIME_CALL_METHOD)},params:{method:method,args:args===undefined?null:args}},"*");
			});
		},
		registerExport:function(name,handler){exports.set(name,handler);},
		reportFocus:function(focus){
			window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(APP_RUNTIME_FOCUS_METHOD)},params:{focus:focus===undefined?null:focus}},"*");
		},
		onNavigate:function(handler){
			if(typeof handler!=="function")return Promise.resolve();
			navHandlers.add(handler);
			if(lastAnchor!==null){return Promise.resolve().then(function(){return handler(lastAnchor);}).then(function(){});}
			return Promise.resolve();
		},
		onStateChange:function(handler){
			var entry={handler:function(){return handler();},running:false,again:false};
			stateHandlers.add(entry);
			return function(){stateHandlers.delete(entry);};
		},
		resize:function(height){window.parent.postMessage({jsonrpc:"2.0",method:"tedix/resize",params:{height:height,empty:drawsNothing()}},"*");},
		present:function(active,speaker,frame){window.parent.postMessage({jsonrpc:"2.0",method:"tedix/present",params:{active:active===true,speaker:speaker,frame:frame}},"*");}
	};
	// An app that only asks Tedix to draw a view leaves its own page empty. The
	// host then gives the frame no space, where no size change would be reported,
	// so the first content of its own is reported as it is added.
	var root=document.getElementById("app");
	function drawsNothing(){
		return Array.prototype.every.call(document.body.childNodes,function(node){
			if(node.nodeType!==1)return node.nodeType!==3||!node.nodeValue.trim();
			return /^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(node.tagName)||(node===root&&!node.firstElementChild&&!node.textContent.trim());
		});
	}
	var wasEmpty=true;
	function reportSize(){wasEmpty=drawsNothing();window.tedix.resize(document.documentElement.scrollHeight);}
	new ResizeObserver(reportSize).observe(document.body);
	var content=new MutationObserver(function(){if(drawsNothing()!==wasEmpty)reportSize();});
	content.observe(document.body,{childList:true,subtree:true,characterData:true});
	var clientLine=0;
	try{var here=/:(\\d+):\\d+\\)?\\s*$/m.exec(new Error().stack||"");if(here)clientLine=Number(here[1])+${CLIENT_LINE_MARKER};}catch(e){}
	var reports=0;
	function describe(value){
		try{
			if(value instanceof Error)return String(value);
			if(typeof value==="string")return value;
			var json=JSON.stringify(value);
			return typeof json==="string"?json:String(value);
		}catch(e){try{return String(value);}catch(e2){return "Unknown error";}}
	}
	function report(kind,message,line){
		if(reports>=${APP_RUNTIME_MAX_ERROR_REPORTS})return;
		reports++;
		try{window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(APP_RUNTIME_ERROR_METHOD)},params:{kind:kind,message:String(message).slice(0,${APP_RUNTIME_MAX_ERROR_BYTES}),line:line}},"*");}catch(e){}
	}
	window.addEventListener("error",function(event){
		var line=clientLine>0&&typeof event.lineno==="number"&&event.lineno>=clientLine?event.lineno-clientLine+1:undefined;
		report("error",event.error?describe(event.error):(event.message||"Script error"),line);
	});
	window.addEventListener("unhandledrejection",function(event){report("rejection",describe(event.reason));});
	var consoleError=console.error;
	console.error=function(){
		consoleError.apply(console,arguments);
		report("console",Array.prototype.map.call(arguments,describe).join(" "));
	};
})();
${APP_RUNTIME_COLOR_SCHEME_SCRIPT}
${APP_RUNTIME_TRANSLATION_SCRIPT}
</script>
<script type="module">
`;
}
