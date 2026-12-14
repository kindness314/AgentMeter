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
	if (!prices.every(Number.isFinite)) return null;
	const amounts = prices.map(value => {
		const amount = new Amount();
		amount.add(value);
		return amount;
	});
	const scale = Math.max(...amounts.map(amount => amount.scale));
	const [input, output, read, write] = amounts.map(amount => amount.units * 10n ** BigInt(scale - amount.scale));
	const cost = new Amount();
	cost.scale = scale + 6;
	return { input, output, read, write, cost, inclusive: inclusiveInput(rate.tool) };
}

export function estimate(event, prices, prompt = cacheInput(event)) {
	if (!prices || prompt == null) return null;
	const writes = inclusiveInput(event.tool) ? 0 : event.cacheWrite;
	if (writes && prices.inclusive) return null;
	const input = prompt - event.cacheRead - writes;
	if (!Number.isSafeInteger(input) || !Number.isSafeInteger(event.output) || !Number.isSafeInteger(event.cacheRead) || !Number.isSafeInteger(writes)) return null;
	prices.cost.units = BigInt(input) * prices.input + BigInt(event.output) * prices.output
		+ BigInt(event.cacheRead) * prices.read + BigInt(writes) * prices.write;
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
function validVersions(versions, updated) {
	if (!Array.isArray(versions) || !versions.length || versions[0]?.from !== 0 || !versions[0].rule) return false;
	let previous = 0;
	for (const version of versions) {
		// Multiple observations in the same millisecond use the last one.
		if (!Number.isSafeInteger(version?.from) || version.from < previous || version.from > updated) return false;
		previous = version.from;
		const rates = version.rule;
		if (rates === null) continue;
		if (!Array.isArray(rates) || rates[0]?.above !== 0) return false;
		let threshold = -1;
		for (const rate of rates) {
			if (!Number.isSafeInteger(rate?.above) || rate.above <= threshold
				|| !validPrice(rate.input) || !validPrice(rate.output)
				|| (rate.cacheRead !== null && !validPrice(rate.cacheRead))
				|| (rate.cacheWrite !== null && !validPrice(rate.cacheWrite))) return false;
			threshold = rate.above;
		}
	}
	return true;
}

// The desktop cache reader and the renderer must accept the same histories.
export function validCatalog(catalog, hosts) {
	if (!Number.isSafeInteger(catalog?.updated) || catalog.updated < 0 || catalog.updated > 8640000000000000
		|| !Number.isSafeInteger(catalog.count) || catalog.count <= 0
		|| !catalog.prices || typeof catalog.prices !== 'object' || Array.isArray(catalog.prices)) return false;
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
		models.set(model,versions.map(({from,rule}) => ({from,rule:rule?.map(({above,input,output,cacheRead,cacheWrite}) => ({
			above,input,output,cacheRead,cacheWrite, currency:'USD', source:'models.dev', provider, observedFrom:from,
		})) ?? null})));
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
function publicRate(book,row,input) {
	const host = row.provider || defaultProviders[row.tool];
	const versions = book.get('catalog')?.get(host)?.get(row.model);
	const rates = applicableRate(versions,row.time);
	if (!rates) return;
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
			writePremium: writes ? writes * (rule.cacheWrite - rule.input) : 0 };
		if (row.toJSON) row = row.toJSON();
		rows[i] = row.amount == null && !row.amountType && !row.currency
			? { ...row, localRate: rule, cacheEstimate, amount, amountType: 'local', currency: rule.currency }
			: { ...row, localRate: rule, cacheEstimate };
	}
}
