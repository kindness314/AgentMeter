import { existsSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validCatalog } from '../web/pricing.js';
import { downloadOfficial, officialUrls, priceText } from './official-prices.mjs';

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

function conflicts(rule, reference) {
	return reference.length !== rule.length || rule.some((row,i)=>{
		const other = reference[i];
		return row.above !== other.above || row.input !== other.input || row.output !== other.output
			|| (row.cacheRead != null && other.cacheRead != null && row.cacheRead !== other.cacheRead)
			|| (row.cacheWrite != null && other.cacheWrite != null && row.cacheWrite !== other.cacheWrite);
	});
}

// Choose the source before recording the observation so a refresh never inserts an intermediate tariff.
function mergeCatalog(data, prior, updated, official) {
	if (prior && !validCatalog(prior)) prior = null;
	if (prior && updated < prior.updated) throw Error('Clock moved backwards');
	const prices = Object.create(null);
	const references = Object.assign(Object.create(null),prior?.references);
	let count = 0, downloaded = false, partial = false;
	function unavailable(provider,model) {
		const models = official?.[provider];
		return !models?.size || models.unparsed?.has(model);
	}
	// Independent observations keep fallback changes from re-dating official verifications.
	function observeReference(key,rule) {
		const history = references[key];
		if (!history) references[key] = [{from:prior?.prices[key] ? updated : 0,rule}];
		else if (JSON.stringify(history.at(-1).rule) !== JSON.stringify(rule)) references[key] = [...history,{from:updated,rule}];
	}
	function referenceWithdrawn(provider,model) {
		return downloaded && !Object.hasOwn(data[provider]?.models ?? {},model);
	}
	function observe(key,rule,metadata) {
		const versions = prior?.prices[key], last = versions?.at(-1);
		if (!versions) prices[key] = [{from:0,rule,...metadata}];
		else if (last.official !== metadata?.official || JSON.stringify(last.rule) !== JSON.stringify(rule)) {
			prices[key] = [...versions,{from:updated,rule,...metadata}];
		} else prices[key] = metadata ? [...versions.slice(0,-1),{...last,...metadata}] : versions;
		count++;
	}
	for (const [provider,host] of Object.entries(data ?? {})) {
		if (!provider || !host?.models || Array.isArray(host.models)) continue;
		for (const [model,entry] of Object.entries(host.models)) {
			const rule = tiers(entry?.cost);
			if (!model) continue;
			const key = JSON.stringify([provider,model]);
			if (!rule) {
				if (prior?.prices[key]?.at(-1).rule) partial = true;
				continue;
			}
			downloaded = true;
			if (official && Object.hasOwn(officialUrls,provider)) {
				if (official[provider]?.has(model) || (unavailable(provider,model) && prior?.prices[key]?.at(-1).official)) {
					observeReference(key,rule);
					continue;
				}
			}
			observe(key,rule);
		}
	}
	const officialStatus = {};
	if (official) for (const provider of Object.keys(officialUrls)) {
		const models = official[provider];
		officialStatus[provider] = models?.unparsed?.size ? 0 : models?.size ?? 0;
		if (!models) continue;
		for (const [model,rule] of models) {
			const key = JSON.stringify([provider,model]);
			const last = prior?.prices[key]?.at(-1);
			const withdrawn = referenceWithdrawn(provider,model);
			if (last?.rule && !last.official && !withdrawn && !references[key]?.at(-1).rule) observeReference(key,last.rule);
			const reference = references[key]?.at(-1).rule;
			observe(key,rule,{official:true,checked:updated,conflict:!withdrawn && (reference ? conflicts(rule,reference) : last?.conflict ?? false)});
		}
	}
	if (!count && !downloaded) throw Error('Empty price catalog');
	if (prior) for (const [key,versions] of Object.entries(prior.prices)) {
		const last = versions.at(-1);
		if (prices[key]) continue;
		const [provider,model] = JSON.parse(key);
		const retain = last.official && official ? unavailable(provider,model) : !referenceWithdrawn(provider,model);
		if (retain) {
			prices[key] = versions;
			if (last.rule) count++;
		} else prices[key] = last.rule ? [...versions,{from:updated,rule:null}] : versions;
	}
	const keys = Object.keys(references);
	for (const key of keys) {
		const history = references[key];
		if (!history.at(-1).rule) continue;
		const [provider,model] = JSON.parse(key);
		if (!prices[key].at(-1).official || referenceWithdrawn(provider,model)) {
			references[key] = [...history,{from:updated,rule:null}];
		}
	}
	return {updated,count,prices,...(keys.length && {references}),...(official && {officialStatus,referenceUpdated:downloaded && !partial ? updated : prior?.referenceUpdated ?? null})};
}

const location = directory => join(directory,'model-prices.json');
function readCatalog(directory) {
	const path = location(directory);
	if (!existsSync(path)) return null;
	const catalog = JSON.parse(readFileSync(path,'utf8'));
	if (!validCatalog(catalog)) throw Error('Invalid price catalog');
	return catalog;
}
async function downloadCatalog() {
	const response = await fetch('https://models.dev/api.json',{signal:AbortSignal.timeout(20000),redirect:'error'});
	return JSON.parse(await priceText(response,24*1024*1024));
}
async function updateCatalog(directory, prior, googleFetch) {
	const [data,official] = await Promise.all([downloadCatalog().catch(()=>null),downloadOfficial(googleFetch)]);
	const catalog = mergeCatalog(data,prior,Date.now(),official);
	if (!validCatalog(catalog)) throw Error('Invalid price catalog');
	const path = location(directory), temp = `${path}.${randomUUID()}`;
	try {
		writeFileSync(temp,JSON.stringify(catalog),{flag:'wx'});
		renameSync(temp,path);
	} finally { rmSync(temp,{force:true}); }
	return catalog;
}
export { readCatalog, updateCatalog, mergeCatalog };
