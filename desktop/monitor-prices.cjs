const { existsSync, readFileSync, renameSync, writeFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { validCatalog } = require('../web/pricing.js');

const valid = value => Number.isFinite(value) && value >= 0;
function tariff(cost) {
	if (!cost || !valid(cost.input) || !valid(cost.output) ||
		(cost.reasoning != null && cost.reasoning !== cost.output) ||
		(cost.cache_read != null && !valid(cost.cache_read)) || (cost.cache_write != null && !valid(cost.cache_write))) return;
	return {input:cost.input, output:cost.output, cacheRead:cost.cache_read ?? null, cacheWrite:cost.cache_write ?? null};
}
function tiers(cost) {
	const base = tariff(cost);
	if (!base) return;
	const rates = [{above:0,...base}];
	if (cost.tiers != null) {
		if (!Array.isArray(cost.tiers) || !cost.tiers.length) return;
		for (const item of cost.tiers) {
			const rate = tariff(item), threshold = item?.tier;
			if (!rate || threshold?.type !== 'context' || !Number.isSafeInteger(threshold.size) || threshold.size <= 0) return;
			rates.push({above:threshold.size,...rate});
		}
		rates.sort((a,b)=>a.above-b.above);
		if (rates.some((t,i)=>i && t.above === rates[i-1].above)) return;
	} else if (cost.context_over_200k) {
		const rate = tariff(cost.context_over_200k);
		if (!rate) return;
		rates.push({above:200000,...rate});
	}
	return rates;
}

// Keep only changes. The first observed tariff provides a reference for older unpriced usage.
function mergeCatalog(data, prior, updated) {
	if (prior && !validCatalog(prior)) prior = null;
	if (prior && updated < prior.updated) throw Error('Clock moved backwards');
	const prices = Object.create(null);
	let count = 0;
	for (const [provider,host] of Object.entries(data)) {
		if (!provider || !host?.models || Array.isArray(host.models)) continue;
		for (const [model,entry] of Object.entries(host.models)) {
			const rule = tiers(entry?.cost);
			if (!rule || !model) continue;
			const key = JSON.stringify([provider,model]);
			const versions = prior?.prices[key];
			prices[key] = !versions ? [{from:0,rule}] : JSON.stringify(versions.at(-1).rule) === JSON.stringify(rule)
				? versions : [...versions,{from:updated,rule}];
			count++;
		}
	}
	if (!count) throw Error('Empty price catalog');
	if (prior) for (const [key,versions] of Object.entries(prior.prices)) {
		if (!prices[key]) prices[key] = versions.at(-1).rule ? [...versions,{from:updated,rule:null}] : versions;
	}
	return {updated,count,prices};
}

const location = directory => join(directory,'model-prices.json');
function readCatalog(directory) {
	const path = location(directory);
	if (!existsSync(path)) return null;
	const catalog = JSON.parse(readFileSync(path,'utf8'));
	if (!validCatalog(catalog)) throw Error('Invalid price catalog');
	return catalog;
}
async function updateCatalog(directory, prior) {
	const response = await fetch('https://models.dev/api.json',{signal:AbortSignal.timeout(20000),redirect:'error'});
	if (!response.ok) throw Error('Price download failed');
	const catalog = mergeCatalog(await response.json(),prior,Date.now());
	const path = location(directory), temp = `${path}.${randomUUID()}`;
	try {
		writeFileSync(temp,JSON.stringify(catalog),{flag:'wx'});
		renameSync(temp,path);
	} finally { rmSync(temp,{force:true}); }
	return catalog;
}
module.exports = { readCatalog, updateCatalog, mergeCatalog };
