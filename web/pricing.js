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

// Parse once per rule. A legacy rule with no date covers the time before the first change.
function startTime(date) {
	if (date === undefined) return -Infinity;
	if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !date.startsWith('0000')) {
		const local = new Date(`${date}T00:00:00`);
		if (local.getDate() === Number(date.slice(-2))) return local.getTime();
	}
	throw new TypeError('生效日期无效，请选择有效的本地日期。');
}

export function priceBook(rules) {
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
	return book;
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

// Only the renderer creates local amounts. Replace rows so open reports retain their original values.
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
		const periods = book.get(row.tool)?.get(row.model)?.get(row.provider ?? '');
		const rule = applicableRate(periods, row.time);
		if (!rule) continue;
		const input = cacheInput(row);
		if (input == null) continue;
		const writes = inclusiveInput(row.tool) ? 0 : row.cacheWrite;
		const output = row.output * rule.output;
		const withoutCache = input * rule.input + output;
		const withCache = (input - row.cacheRead - writes) * rule.input + output
			+ row.cacheRead * rule.cacheRead + writes * rule.cacheWrite;
		if (!Number.isFinite(withCache) || !Number.isFinite(withoutCache)) continue;
		const cacheEstimate = { currency: rule.currency, count: 1, withoutCache, withCache,
			readSavings: row.cacheRead ? row.cacheRead * (rule.input - rule.cacheRead) : 0,
			writePremium: writes ? writes * (rule.cacheWrite - rule.input) : 0 };
		rows[i] = row.amount == null && !row.amountType && !row.currency
			? { ...row, localRate: rule, cacheEstimate, amount: withCache / 1e6, amountType: 'local', currency: rule.currency }
			: { ...row, localRate: rule, cacheEstimate };
	}
}
