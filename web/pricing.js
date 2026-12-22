import { Amount } from './amount.js';

const separateCache = new Set(['omp', 'pi', 'claude', 'opencode', 'antigravity', 'dsh']);
export const inclusiveInput = tool => tool === 'codex' || tool === 'gemini';
export const supportsRates = tool => separateCache.has(tool) || inclusiveInput(tool);

// Zero is a known count. Null means the adapter cannot establish the complete input.
export function cacheInput(row) {
	if (row.kind !== 'usage' || row.cacheRead == null || row.input == null) return null;
	if (inclusiveInput(row.tool)) return row.cacheRead <= row.input ? row.input : null;
	if (row.cacheWrite == null || !separateCache.has(row.tool)) return null;
	return row.input + row.cacheRead + row.cacheWrite;
}

// Align decimal rates once. Scenario comparisons also need the unrounded integer sum.
export function tariff(rate) {
	if (!rate) return null;
	const prices = [rate.input, rate.output, rate.cacheRead, rate.cacheWrite];
	if (rate.cacheWriteLong != null) prices.push(rate.cacheWriteLong);
	if (!prices.every(Number.isFinite)) return null;
	const amounts = prices.map(value => {
		const amount = new Amount();
		amount.add(value);
		return amount;
	});
	const scale = Math.max(...amounts.map(amount => amount.scale));
	const [input, output, read, write, longWrite] = amounts.map(amount => amount.units * 10n ** BigInt(scale - amount.scale));
	const cost = new Amount();
	cost.scale = scale + 6;
	return { input, output, read, write, longWrite, cost, inclusive: inclusiveInput(rate.tool) };
}

export function estimate(event, prices, prompt = cacheInput(event)) {
	if (!prices || prompt == null) return null;
	const writes = inclusiveInput(event.tool) ? 0 : event.cacheWrite;
	if (writes && prices.inclusive) return null;
	const input = prompt - event.cacheRead - writes;
	if (!Number.isSafeInteger(input) || !Number.isSafeInteger(event.output) || !Number.isSafeInteger(event.cacheRead) || !Number.isSafeInteger(writes)) return null;
	const long = writes && prices.longWrite != null && prices.longWrite !== prices.write ? event.cacheWriteLong : 0;
	if (!Number.isSafeInteger(long) || long < 0 || long > writes || input < 0 || event.output < 0 || event.cacheRead < 0) return null;
	prices.cost.units = BigInt(input) * prices.input + BigInt(event.output) * prices.output
		+ BigInt(event.cacheRead) * prices.read + BigInt(writes - long) * prices.write;
	if (long) prices.cost.units += BigInt(long) * prices.longWrite;
	const cost = prices.cost.number();
	return Number.isFinite(cost) ? cost : null;
}

const compiled = new WeakMap();

// Only a zero token count can use a missing public cache price.
export function localTariff(rule, row) {
	if (!rule || (row.cacheRead && rule.cacheRead == null)
		|| (!inclusiveInput(row.tool) && row.cacheWrite && rule.cacheWrite == null)) return null;
	let prices = compiled.get(rule);
	if (!prices) {
		prices = tariff({...rule,cacheRead:rule.cacheRead ?? 0,cacheWrite:rule.cacheWrite ?? 0});
		if (prices) compiled.set(rule,prices);
	}
	return prices;
}

const validPrice = value => Number.isFinite(value) && value >= 0;
function validVersions(versions, updated, reference = false) {
	if (!Array.isArray(versions) || !versions[0]?.rule || (!reference && versions[0].from !== 0)) return false;
	let previous = 0;
	for (const version of versions) {
		// Multiple observations in the same millisecond use the last one.
		if (!Number.isSafeInteger(version?.from) || version.from < previous || version.from > updated) return false;
		previous = version.from;
		if (version.official != null && typeof version.official !== 'boolean') return false;
		if (reference && version.official) return false;
		if (version.official && (!Number.isSafeInteger(version.checked) || version.checked < version.from || version.checked > updated)) return false;
		if (version.conflict != null && typeof version.conflict !== 'boolean') return false;
		const rates = version.rule;
		if (rates === null) continue;
		if (!Array.isArray(rates) || rates[0]?.above !== 0) return false;
		let threshold = -1;
		for (const rate of rates) {
			if (!Number.isSafeInteger(rate?.above) || rate.above <= threshold
				|| !validPrice(rate.input) || !validPrice(rate.output)
				|| (rate.cacheRead !== null && !validPrice(rate.cacheRead))
				|| (rate.cacheWrite !== null && !validPrice(rate.cacheWrite))
				|| (rate.cacheWriteLong != null && (!validPrice(rate.cacheWriteLong) || rate.cacheWrite == null))
				|| (rate.peakFactor != null && (!version.official || rate.peakFactor !== 2))) return false;
			threshold = rate.above;
		}
	}
	return true;
}

function publicPeriods(versions,provider) {
	return versions.map(({from,rule,official,checked,conflict}) => ({from,rule:rule?.map(({above,input,output,cacheRead,cacheWrite,cacheWriteLong,peakFactor}) => ({
		above,input,output,cacheRead,cacheWrite, currency:'USD', source:official ? 'official' : 'models.dev', provider, observedFrom:from,
		...(official ? {checked,conflict,cacheWriteLong,peakFactor} : {}),
	})) ?? null}));
}

// The desktop cache reader and the renderer must accept the same histories.
export function validCatalog(catalog, hosts) {
	if (!Number.isSafeInteger(catalog?.updated) || catalog.updated < 0 || catalog.updated > 8640000000000000
		|| !Number.isSafeInteger(catalog.count) || catalog.count <= 0
		|| !catalog.prices || typeof catalog.prices !== 'object' || Array.isArray(catalog.prices)) return false;
	if (catalog.officialStatus != null && (typeof catalog.officialStatus !== 'object' || Array.isArray(catalog.officialStatus)
		|| Object.values(catalog.officialStatus).some(n => !Number.isSafeInteger(n) || n < 0))) return false;
	if (catalog.references != null) {
		if (typeof catalog.references !== 'object' || Array.isArray(catalog.references)) return false;
		for (const [key,versions] of Object.entries(catalog.references)) {
			if (!Object.hasOwn(catalog.prices,key) || !validVersions(versions,catalog.updated,true)) return false;
		}
	}
	let active = 0;
	for (const [key,versions] of Object.entries(catalog.prices)) {
		let pair;
		try { pair = JSON.parse(key); } catch { return false; }
		if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(id => typeof id === 'string' && id)
			|| JSON.stringify(pair) !== key || !validVersions(versions,catalog.updated)) return false;
		if (versions.at(-1).rule) active++;
		if (!hosts) continue;
		const [provider,model] = pair;
		let models = hosts.get(provider);
		if (!models) hosts.set(provider,models = new Map());
		const reference = catalog.references?.[key];
		models.set(model,{primary:publicPeriods(versions,provider),reference:reference && publicPeriods(reference,provider)});
	}
	return active === catalog.count;
}

// Parse once per rule. A legacy rule with no date covers the time before the first change.
function startTime(date) {
	if (date === undefined) return -Infinity;
	if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !date.startsWith('0000')) {
		const local = new Date(`${date}T00:00:00`);
		if (local.getDate() === Number(date.slice(-2))) return local.getTime();
	}
	throw new TypeError('生效日期无效，请选择有效的本地日期。');
}

export function priceBook(rules, catalog = null) {
	if (!Array.isArray(rules)) throw new TypeError('单价格式无效');
	const book = new Map();
	for (const rule of rules) {
		const { tool, model, provider, currency, input, output, cacheRead, cacheWrite } = rule;
		if (!supportsRates(tool) || typeof model !== 'string' || !model.trim() || typeof provider !== 'string'
			|| typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)
			|| ![input, output, cacheRead, cacheWrite].every(value => Number.isFinite(value) && value >= 0)
			|| (inclusiveInput(tool) && cacheWrite !== 0)) throw new TypeError('请检查模型、币种和单价');
		let models = book.get(tool);
		if (!models) book.set(tool, models = new Map());
		let hosts = models.get(model);
		if (!hosts) models.set(model, hosts = new Map());
		let periods = hosts.get(provider);
		if (!periods) hosts.set(provider, periods = []);
		periods.push({ from: startTime(rule.effectiveFrom), rule });
	}
	for (const models of book.values()) for (const hosts of models.values()) for (const periods of hosts.values()) {
		if (periods.length === 1) continue;
		periods.sort((a, b) => a.from - b.from);
		for (let i = 1; i < periods.length; i++) {
			if (periods[i].from === periods[i - 1].from) {
				const start = periods[i].rule.effectiveFrom ?? '基础价';
				throw new Error(`该工具、供应商和模型在此起点（${start}）已有单价，请编辑已有记录。`);
			}
		}
	}
	if (catalog) {
		const hosts = new Map();
		if (validCatalog(catalog,hosts)) book.set('catalog',hosts);
	}
	return book;
}

const defaultProviders = {codex:'openai',gemini:'google',claude:'anthropic'};
// State Council holiday schedules, YYYY -> inclusive MMDD intervals. The two
// UTC peak windows both fall on the same calendar day in mainland China.
const holidays = new Map([
	[2026,[[101,103],[215,223],[404,406],[501,505],[619,621],[925,927],[1001,1007]]],
	[2027,[[101,103],[205,213],[403,405],[501,505],[609,609],[915,915],[1001,1007]]],
]);
const peakRates = new WeakMap();
function scheduledRate(rate,time,latest) {
	if (!rate?.peakFactor) return rate;
	if (!Number.isSafeInteger(time) || (!latest && time < Date.UTC(2026,7,16,16))) return null;
	const date = new Date(time), hour = date.getUTCHours();
	if (date.getUTCDay() === 0 || date.getUTCDay() === 6 || hour < 1 || (hour >= 4 && hour < 6) || hour >= 10) return rate;
	const days = holidays.get(date.getUTCFullYear());
	if (!days) return null;
	const day = (date.getUTCMonth()+1)*100 + date.getUTCDate();
	if (days.some(([start,end])=>start <= day && day <= end)) return rate;
	let peak = peakRates.get(rate);
	if (!peak) {
		peak = {...rate,peak:true};
		for (const field of ['input','output','cacheRead','cacheWrite','cacheWriteLong']) {
			if (rate[field] != null) peak[field] = rate[field] * rate.peakFactor;
		}
		peakRates.set(rate,peak);
	}
	return peak;
}

// DeepSeek publishes these legacy API names and 1017/1214 revisions under
// the same Flash tariff. Keep the list exact so a new variant cannot inherit it.
const flashAliases = new Set(['deepseek-v4-flash','deepseek-v4-flash-vision-exp','deepseek-v4.1-flash',
	'deepseek-v4-1-flash-261017','deepseek-v4.1-flash-1017','deepseek-v4.1-flash-1214']);
function publisherModel(model) {
	const id = model.slice(model.lastIndexOf('/')+1);
	return flashAliases.has(id) ? 'deepseek-flash' : id;
}
function publisherOf(id) {
	if (id.startsWith('gpt-')) return 'openai';
	if (id.startsWith('claude-')) return 'anthropic';
	if (id.startsWith('gemini-')) return 'google';
	if (id.startsWith('deepseek-')) return 'deepseek';
	if (id.startsWith('glm-')) return 'zai';
}

function publicRate(book,row,input,latest=false,equivalent=false) {
	const catalog = book.get('catalog');
	if (!catalog || !row.model) return;
	const host = row.provider || defaultProviders[row.tool];
	const time = latest ? Infinity : row.time;
	let model = catalog.get(host)?.get(row.model);
	let rates = applicableRate(model?.primary,time);
	const routed = rates;
	// For equivalence only, a client may name a routing service instead of the
	// publisher. Require the exact published model ID; never strip model suffixes.
	if (equivalent && rates?.[0].source !== 'official') {
		const id = publisherModel(row.model);
		const publisher = publisherOf(id);
		if (publisher && (publisher !== host || id !== row.model)) {
			const candidate = catalog.get(publisher)?.get(id);
			const published = applicableRate(candidate?.primary,time);
			if (published?.[0].source === 'official' || !rates) {
				model = candidate;
				rates = published;
			}
		}
	}
	if (!rates) return;
	const rate = scheduledRate(contextRate(rates,input),row.time,latest);
	if (rate?.source === 'official' && !localTariff(rate,row)) {
		const reference = applicableRate(model.reference,time);
		if (reference) {
			const fallback = contextRate(reference,input);
			if (localTariff(fallback,row)) return fallback;
		}
		if (routed && rates !== routed) return contextRate(routed,input);
	}
	return rate;
}

function contextRate(rates,input) {
	let index = rates.length - 1;
	while (index && input <= rates[index].above) index--;
	return rates[index];
}

function applicableRate(periods, time) {
	if (!periods || time < periods[0].from) return;
	let low = 0, high = periods.length;
	while (low + 1 < high) {
		const mid = (low + high) >>> 1;
		if (periods[mid].from <= time) low = mid;
		else high = mid;
	}
	return periods[low].rule;
}

// Use a base model only for API equivalence when an exact variant price is unavailable.
const agyBaseModels = new Map([
	['gemini-4-hydrogen-tiered-high', 'gemini-4-hydrogen'],
	['gemini-4-hydrogen-tiered-xhigh', 'gemini-4-hydrogen'],
	['claude-opus-5-5-medium', 'claude-opus-5-5'],
	['claude-opus-5-5-high', 'claude-opus-5-5'],
]);

// Revalue the selected workload without changing any ledger rows, even if a
// source estimate is already present. Only comparable USD rates enter this sum.
export function equivalentSummary(rows,book,latest=false) {
	const official = new Amount(), supplement = new Amount(), source = new Amount();
	const reasons = {};
	const now = latest ? Date.now() : 0;
	let count=0, priced=0, officialCount=0, sourceCount=0, unpricedTokens=0, unknownTokens=0;
	for (let row of rows) {
		if (row.kind !== 'usage') continue;
		count++;
		if (row.amountType === 'estimated' && row.currency === 'USD' && Number.isFinite(row.amount)) {
			source.add(row.amount);
			sourceCount++;
		}
		// DeepSeek's token tariff has only cache hit/miss input and output.
		// dsh omits the separate write counter. Do not infer missing reads.
		if (row.tool === 'dsh' && row.cacheWrite == null && row.model) {
			const id = publisherModel(row.model);
			if (id === 'deepseek-v4-pro' || id === 'deepseek-flash') row = {...(row.toJSON ? row.toJSON() : row),cacheWrite:0};
		}
		const input = cacheInput(row);
		let reason;
		if (!row.model) reason = '模型未知';
		else if (input == null || row.output == null) reason = '用量拆分不全';
		else {
			let rule = publicRate(book,row,input,latest,true);
			if (rule?.source !== 'official' || !localTariff(rule,row)) {
				const manual = applicableRate(book.get(row.tool)?.get(row.model)?.get(row.provider ?? ''),latest ? now : row.time);
				if (manual?.currency === 'USD') rule = manual;
			}
			const base = rule === undefined && row.tool === 'antigravity' && agyBaseModels.get(row.model);
			if (base) rule = publicRate(book,{tool:row.tool,model:base,time:row.time,cacheRead:row.cacheRead,
				cacheWrite:row.cacheWrite},input,latest,true);
			const prices = localTariff(rule,row);
			if (estimate(row,prices,input) != null) {
				const verified = !base && rule.source === 'official';
				(verified ? official : supplement).combine(prices.cost.units,prices.cost.scale);
				if (verified) officialCount++;
				priced++;
				continue;
			}
			reason = rule === null ? '峰谷时段无法核实' : !rule ? '缺少美元报价' : !prices ? '缺少缓存单价'
				: row.cacheWrite && rule.cacheWriteLong != null ? '缓存写入时长不明' : '用量拆分不全';
		}
		reasons[reason] = (reasons[reason] ?? 0)+1;
		if (row.total == null) unknownTokens++;
		else unpricedTokens += row.total;
	}
	const officialAmount = official.number();
	official.combine(supplement.units,supplement.scale);
	return {amount:official.number(),officialAmount,supplementAmount:supplement.number(),sourceAmount:source.number(),
		count,priced,officialCount,sourceCount,unpricedTokens,unknownTokens,reasons};
}

// Keep calculations in millionths of the currency until the final sum. Both scenarios
// use the same output price, even for requests with a separately reported charge.
export function cacheCostSummary({ currency, count, withoutCache, withCache, readSavings, writePremium }) {
	// Equal decimal discounts and premiums can differ by one rounding step.
	const difference = readSavings - writePremium;
	const net = Math.abs(difference) <= Number.EPSILON * (Math.abs(readSavings) + Math.abs(writePremium)) ? 0 : difference;
	return { currency, count, withoutCache: withoutCache / 1e6, withCache: withCache / 1e6,
		readSavings: readSavings / 1e6, writePremium: writePremium / 1e6, netSavings: net / 1e6,
		savingsRate: withoutCache > 0 ? net / withoutCache : null };
}

// Replace rows so open reports retain their original values.
export function applyPrices(rows, book) {
	for (let i = 0; i < rows.length; i++) {
		let row = rows[i];
		if (row.amountType === 'local') {
			const { amount, amountType, currency, cacheEstimate, localRate, ...source } = row;
			rows[i] = row = source;
		} else if (row.cacheEstimate) {
			const { cacheEstimate, localRate, ...source } = row;
			rows[i] = row = source;
		}
		if (row.kind !== 'usage' || row.output == null) continue;
		const input = cacheInput(row);
		if (input == null) continue;
		const periods = book.get(row.tool)?.get(row.model)?.get(row.provider ?? '');
		const rule = applicableRate(periods, row.time) ?? publicRate(book,row,input);
		const writes = inclusiveInput(row.tool) ? 0 : row.cacheWrite;
		const prices = localTariff(rule,row);
		const amount = estimate(row,prices,input);
		if (amount == null) continue;
		const withoutCache = input * rule.input + row.output * rule.output;
		const withCache = Number(`${prices.cost.units}e-${prices.cost.scale-6}`);
		if (!Number.isFinite(withCache) || !Number.isFinite(withoutCache)) continue;
		const cacheEstimate = { currency: rule.currency, count: 1, withoutCache, withCache,
			readSavings: row.cacheRead ? row.cacheRead * (rule.input - rule.cacheRead) : 0,
			writePremium: writes ? writes * (rule.cacheWrite - rule.input)
				+ (rule.cacheWriteLong != null ? (row.cacheWriteLong ?? 0) * (rule.cacheWriteLong - rule.cacheWrite) : 0) : 0 };
		if (row.toJSON) row = row.toJSON();
		rows[i] = row.amount == null && !row.amountType && !row.currency
			? { ...row, localRate: rule, cacheEstimate, amount, amountType: 'local', currency: rule.currency }
			: { ...row, localRate: rule, cacheEstimate };
	}
}
