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

// Only the renderer creates local amounts. Replace rows so open reports retain their original values.
export function applyPrices(rows, book) {
	for (let i = 0; i < rows.length; i++) {
		let row = rows[i];
		if (row.amountType === 'local') {
			const { amount, amountType, currency, ...source } = row;
			rows[i] = row = source;
		}
		if (row.kind !== 'usage' || row.amount != null || row.amountType || row.currency || row.output == null) continue;
		const rule = book.get(row.tool)?.get(row.model)?.get(row.provider ?? '');
		if (!rule || cacheInput(row) == null) continue;
		const fresh = inclusiveInput(row.tool) ? row.input - row.cacheRead : row.input;
		const amount = (fresh * rule.input + row.output * rule.output + row.cacheRead * rule.cacheRead
			+ (row.cacheWrite ?? 0) * rule.cacheWrite) / 1_000_000;
		if (Number.isFinite(amount)) rows[i] = { ...row, amount, amountType: 'local', currency: rule.currency };
	}
}
