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
		if (hosts.has(provider)) throw new Error('该工具、供应商和模型已有单价，请编辑已有记录。');
		hosts.set(provider, rule);
	}
	return book;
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
			const { amount, amountType, currency, cacheEstimate, ...source } = row;
			rows[i] = row = source;
		} else if (row.cacheEstimate) {
			const { cacheEstimate, ...source } = row;
			rows[i] = row = source;
		}
		if (row.kind !== 'usage' || row.output == null) continue;
		const rule = book.get(row.tool)?.get(row.model)?.get(row.provider ?? '');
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
			? { ...row, cacheEstimate, amount: withCache / 1e6, amountType: 'local', currency: rule.currency }
			: { ...row, cacheEstimate };
	}
}
