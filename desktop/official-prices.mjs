export const officialUrls = {
	openai:'https://developers.openai.com/api/docs/pricing.md',
	anthropic:'https://platform.claude.com/docs/en/about-claude/pricing.md',
	google:'https://aistudio.google.com/docs/pricing.md',
	deepseek:'https://api-docs.deepseek.com/quick_start/pricing/',
};

function dollars(value) {
	return /^\$\d+(?:\.\d+)?$/.test(value) ? Number(value.slice(1)) : NaN;
}
function rate(above,input,output,cacheRead,cacheWrite = null,cacheWriteLong = null) {
	const row = {above,input,output,cacheRead,cacheWrite};
	if (cacheWriteLong !== null) row.cacheWriteLong = cacheWriteLong;
	return row;
}
function add(prices,id,rule) {
	if (rule.some(row => !Number.isSafeInteger(row.above) || Object.values(row).some(n => n !== null && !Number.isFinite(n)))) return;
	if (prices.has(id)) throw Error('Ambiguous official model price');
	prices.set(id,rule);
	prices.unparsed.delete(id);
}
function* tables(text) {
	for (const [table] of text.matchAll(/(?:^\|[^\n]+\|(?:\n|$))+/gm)) {
		const [header,divider,...rows] = table.trim().split('\n').map(line=>line.slice(1,-1).split('|').map(s=>s.trim()));
		if (divider?.every(cell=>/^:?-+:?$/.test(cell))) yield [header.join('|'),rows];
	}
}

function openai(text,prices) {
	const section = text.split('### Standard pricing data')[1]?.trimStart().split(/\n(?=[^|\s])/)[0];
	if (!section || !text.includes('Prices per 1M tokens')) return;
	for (const [,id] of section.matchAll(/^\|\s*(gpt-[a-z0-9.-]+)(?=[\s|])/gm)) prices.unparsed.add(id);
	const columns = ['Short','Long'].flatMap(prefix=>['input','output','cached input','30m write','12h write'].map(key=>`${prefix} context ${key}`));
	for (const [header,rows] of tables(section)) {
		const split = header === 'Model|'+columns.join('|');
		if (!split && header !== 'Model|Input|Output|Cached input') continue;
		for (const [label,...cells] of rows) {
			if (cells.length !== (split ? 10 : 3)) continue;
			// The official short/long selector uses ≤272K and >272K input tokens.
			const id = split ? label.replace(/ \(<272K context length\)$/,'') : label;
			if (!/^gpt-[a-z0-9.-]+$/.test(id)) continue;
			const values = cells.map((cell,i)=>cell === '-' && i%5 >= 2 ? null : dollars(cell));
			const rule = [rate(0,...values.slice(0,5))];
			if (split) rule.push(rate(272000,...values.slice(5)));
			add(prices,id,rule);
		}
	}
}

function anthropic(text,prices) {
	for (const [header,rows] of tables(text)) {
		if (header !== 'Model|Base input tokens|5m cache writes|1h cache writes|Cache hits and refreshes|Output tokens') continue;
		let short;
		for (const [label,...cells] of rows) {
			const match = label.match(/^(Claude (?:Fable|Mythos|Opus|Sonnet|Haiku) \d+(?:\.\d+)?)(?: \(for prompts (up to|over) ([\d,]+) tokens\)| \(\[limited availability\]\([^)]+\)\))?$/);
			if (!match) continue;
			const id = match[1].toLowerCase().replace(/[ .]/g,'-');
			prices.unparsed.add(id);
			if (cells.length !== 5) continue;
			const threshold = Number(match[3]?.replaceAll(',',''));
			const [input,write,long,read,output] = cells.map(cell=>dollars(cell.match(/^(\$[\d.]+) \/ MTok(?:<sup>\d+<\/sup>)?$/)?.[1]));
			const row = rate(match[2] === 'over' ? threshold : 0,input,output,read,write,long);
			if (!match[2]) add(prices,id,[row]);
			else if (match[2] === 'up to') short = {id,threshold,row};
			else if (threshold > 0 && short?.id === id && short.threshold === threshold) add(prices,id,[short.row,row]);
		}
		return;
	}
}

function googleCell(cell) {
	const text = cell.replace(/\s+/g,' ').replace(/ \$[\d.]+ \/ 1,000,000 tokens per hour.*$/,'');
	const tiers = text.match(/^(\$[\d.]+), prompts <= (\d+)k tokens (\$[\d.]+), prompts > \2k(?: tokens)?$/i);
	if (tiers) return [dollars(tiers[1]),Number(tiers[2])*1000,dollars(tiers[3])];
	const single = text.match(/^(\$[\d.]+)(?: \(text(?: \/ (?:image|video|audio))*\)(?: \$[\d.]+ \(audio\))?| Implicit caching only .*?)?$/i);
	if (single) return [dollars(single[1])];
}
function google(text,prices) {
	for (const section of text.split(/^## /m)) {
		const html = section.match(/^Standard\s*<table\b[^>]*>([\s\S]*?)<\/table>/m);
		const table = html ?? section.match(/\{% tab title="Standard" %\}\s*\{% table %\}([\s\S]*?)\{% \/table %\}/);
		const ids = Array.from(section.slice(0,table?.index).matchAll(/\[`(gemini-[a-z0-9.-]+)`\]\(\/docs\/models\//g),match=>match[1]);
		for (const id of ids) prices.unparsed.add(id);
		if (!table) continue;
		// Match cell boundaries only. Literal <= and > specify context bands.
		const rows = html ? Array.from(table[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi),([,row])=>
			Array.from(row.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi),([,,cell])=>cell.trim()))
			: table[1].trim().split(/^\s*---\s*$/m).map(row=>row.trim().split(/^\s*\* /m).slice(1).map(s=>s.trim()));
		if (rows[0]?.join('|') !== 'Feature|Free Tier|Paid Tier, per 1M tokens in USD') continue;
		const fields = [/^Input price(?: \(text, image, video\))?$/, /^Output price(?: \(including thinking tokens\))?$/, /^Context caching price$/];
		const cells = fields.map(pattern=>{
			const matches = rows.filter(([name])=>pattern.test(name));
			if (matches.length === 1 && matches[0].length === 3) return googleCell(matches[0][2]);
		});
		const threshold = cells[0]?.[1];
		if (cells.some(cell=>!cell || cell[1] !== threshold) || threshold === 0) continue;
		const rule = [rate(0,...cells.map(cell=>cell[0]))];
		if (threshold) rule.push(rate(threshold,...cells.map(cell=>cell[2])));
		for (const id of ids) add(prices,id,rule);
	}
}

function deepseek(text,prices) {
	const table = text.match(/<table\b[^>]*>([\s\S]*?)<\/table>/i)?.[1];
	if (!table) return;
	const rows = Array.from(table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi),([,row])=>
		Array.from(row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi),([,cell])=>cell.replace(/<sup>\(\d+\)<\/sup>/g,'').replace(/<br\s*\/?>/gi,' ').trim()));
	if (rows[0]?.[0] !== 'MODEL') return;
	const ids = rows[0].slice(1), start = rows.findIndex(row=>row[0] === 'PRICING');
	if (start < 0) return;
	const labels = ['PRICING|1M INPUT TOKENS (CACHE HIT)|OFF-PEAK','PEAK','1M INPUT TOKENS (CACHE MISS)|OFF-PEAK','PEAK','1M OUTPUT TOKENS|OFF-PEAK','PEAK'];
	if (!labels.every((label,i)=>rows[start+i]?.slice(0,-ids.length).join('|') === label)) return;
	for (const [index,id] of ids.entries()) {
		if (!/^deepseek-[a-z0-9.-]+$/.test(id)) continue;
		prices.unparsed.add(id);
		const [read,peakRead,input,peakInput,output,peakOutput] = labels.map((_,i)=>dollars(rows[start+i].at(index-ids.length)));
		if (peakRead === read*2 && peakInput === input*2 && peakOutput === output*2) add(prices,id,[{...rate(0,input,output,read),peakFactor:2}]);
	}
}

const parsers = {openai,anthropic,google,deepseek};
export function parseOfficial(provider,text) {
	const prices = new Map();
	// Presence without a usable price is not evidence of withdrawal.
	prices.unparsed = new Set();
	parsers[provider](text.replaceAll('\r\n','\n'),prices);
	return prices;
}
// Count decoded bytes so chunked and compressed responses obey the same limit.
export async function priceText(response,limit) {
	if (!response.ok || !response.body) throw Error('Price download failed');
	const decoder = new TextDecoder();
	let text = '';
	for await (const chunk of response.body) {
		limit -= chunk.byteLength;
		if (limit < 0) throw Error('Price response too large');
		text += decoder.decode(chunk,{stream:true});
	}
	return text + decoder.decode();
}

export async function downloadOfficial(googleFetch) {
	const providers = Object.keys(officialUrls);
	const results = await Promise.allSettled(providers.map(async provider=>{
		const request = provider === 'google' ? googleFetch : fetch;
		const response = await request(officialUrls[provider],{signal:AbortSignal.timeout(20000),redirect:'error',credentials:'omit',cache:'no-store'});
		return parseOfficial(provider,await priceText(response,2*1024*1024));
	}));
	return Object.fromEntries(providers.map((provider,i)=>[provider,results[i].value ?? new Map()]));
}
