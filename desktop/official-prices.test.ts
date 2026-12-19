import { expect, test } from 'bun:test';
import { parseOfficial, priceText } from './official-prices.mjs';
import { mergeCatalog } from './monitor-prices.mjs';

const standard = `Prices per 1M tokens.
### Standard pricing data

| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-5.4 (<272K context length) | $2.50 | $15 | $0.25 | - | - | $5 | $22.50 | $0.50 | - | - |

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-5.4-mini | $0.75 | $4.50 | $0.075 |
`;

test('OpenAI uses only standard text tables and keeps both context bands', () => {
	const prices = parseOfficial('openai',standard + standard.replace('Standard','Fast').replace('$15','$99'));
	expect(prices.get('gpt-5.4')).toMatchObject([{above:0,output:15},{above:272000,input:5,output:22.5}]);
	expect(prices.get('gpt-5.4-mini')?.[0].cacheRead).toBe(0.075);
	expect(parseOfficial('openai',standard.replace('$22.50','unknown')).has('gpt-5.4')).toBe(false);
});

test('Claude separates cache expiry prices and rejects a lone short context row', () => {
	const source = `| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| :---- | :---- | :---- | :---- | :---- | :---- |
| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |
`;
	expect(parseOfficial('anthropic',source).size).toBe(0);
	const prices = parseOfficial('anthropic',source + '| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |');
	expect(prices.get('claude-haiku-5-5')).toMatchObject([{cacheWrite:0.125,cacheWriteLong:0.2},{above:100000,cacheRead:0.05}]);
});

test('Gemini paid standard prices exclude storage and batch charges', () => {
	const source = '## Gemini Pro\n*[`gemini-pro`](/docs/models/gemini-pro)*\n' + `
{% tab title="Standard" %}
{% table %}
* Feature
* Free Tier
* Paid Tier, per 1M tokens in USD
---
* Input price
* Free
* $2, prompts <= 200k tokens
$4, prompts > 200k tokens
---
* Output price (including thinking tokens)
* Free
* $12, prompts <= 200k tokens
$18, prompts > 200k
---
* Context caching price
* Free
* $0.20, prompts <= 200k tokens
$0.40, prompts > 200k
$1 / 1,000,000 tokens per hour (storage price)
{% /table %}`;
	expect(parseOfficial('google',source).get('gemini-pro')).toMatchObject([{input:2},{above:200000,output:18,cacheRead:0.4}]);
	expect(parseOfficial('google',source.replace('Standard','Batch')).size).toBe(0);
});

test('Google HTML tables keep paid standard text rates and model aliases within their own section', () => {
	const row = (name:string,price:string,tag='td') => `<tr><${tag}>${name}</${tag}><${tag}>Free Tier</${tag}><${tag}>\n${price}\n</${tag}></tr>`;
	const table = `<table><thead>${row('Feature','Paid Tier, per 1M tokens in USD','th')}</thead><tbody>
		${row('Input price','$2, prompts <= 200k tokens\n$4, prompts > 200k tokens','th')}
		${row('Output price (including thinking tokens)','$12, prompts <= 200k tokens\n$18, prompts > 200k')}
		${row('Context caching price','$0.20, prompts <= 200k tokens\n$0.40, prompts > 200k\n$4.50 / 1,000,000 tokens per hour (storage price)')}
	</tbody></table>`;
	const source = '## Gemini Pro\n*[`gemini-pro`](/docs/models/gemini-pro) and\n[`gemini-pro-tools`](/docs/models/gemini-pro#tools)*\nStandard\n\n' + table + '\nBatch\n' + table.replace('$12','$6') + '\n[`gemini-other`](/docs/models/gemini-other)';
	const prices = parseOfficial('google',source);
	expect([...prices.keys()]).toEqual(['gemini-pro','gemini-pro-tools']);
	expect(prices.get('gemini-pro-tools')).toMatchObject([{input:2,output:12,cacheRead:0.2},{above:200000,input:4,output:18,cacheRead:0.4}]);
	for (const invalid of [source.replace('Standard','Batch'),source.replace('USD','EUR'),source.replace('> 200k','> 300k'),source.replace('Input price','Audio input price')]) {
		expect(parseOfficial('google',invalid).size).toBe(0);
	}
});

test('Gemini single rates distinguish implicit caching, audio and storage fees', () => {
	const source = '## Gemini Flash\n*[`gemini-flash`](/docs/models/gemini-flash)*\nStandard\n' + `<table>
		<tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr>
		<tr><th>Input price (text, image, video)</th><th>Free</th><th>$0.10 (text / image / video)\n$0.30 (audio)</th></tr>
		<tr><td>Output price</td><td>Free</td><td>$0.40</td></tr>
		<tr><td>Context caching price</td><td>Free</td><td>$0.01\nImplicit caching only (explicit caching is not supported).</td></tr>
	</table>`;
	expect(parseOfficial('google',source).get('gemini-flash')).toMatchObject([{input:0.1,output:0.4,cacheRead:0.01}]);
	expect(parseOfficial('google',source.replace('$0.40','$0.40 (audio)')).size).toBe(0);
});

test('DeepSeek accepts only a consistent peak multiplier', () => {
	const rows = [['MODEL','deepseek-flash<sup>(1)</sup>'],['PRICING','1M INPUT TOKENS<br>(CACHE HIT)','OFF-PEAK','$0.003'],['PEAK','$0.006'],
		['1M INPUT TOKENS (CACHE MISS)','OFF-PEAK','$0.15'],['PEAK','$0.3'],['1M OUTPUT TOKENS','OFF-PEAK','$0.6'],['PEAK','$1.2']];
	const html = '<table>'+rows.map(row=>`<tr><td>${row.join('</td><td>')}</td></tr>`).join('')+'</table>';
	expect(parseOfficial('deepseek',html).get('deepseek-flash')).toMatchObject([{input:0.15,cacheRead:0.003,output:0.6,peakFactor:2}]);
	expect(parseOfficial('deepseek',html.replace('$1.2','$2')).size).toBe(0);
});

test('download size is bounded by decoded bytes even without content length',async()=>{
	expect(await priceText(new Response('美元'),6)).toBe('美元');
	await expect(priceText(new Response('美元'),5)).rejects.toThrow('too large');
});

test('the first partial observation keeps usable quotes and schedules an early retry',()=>{
	const data={openai:{models:{'gpt-5.4':{cost:{input:1,output:2}}}}};
	const first=mergeCatalog(data,null,1,{openai:parseOfficial('openai',standard.replace('$22.50','unknown'))});
	expect(first.officialStatus.openai).toBe(0);
	expect(first.referenceUpdated).toBe(1);
	expect(first.prices[JSON.stringify(['openai','gpt-5.4-mini'])][0].official).toBe(true);
	expect(mergeCatalog(data,first,2,{openai:parseOfficial('openai',standard)}).officialStatus.openai).toBe(2);
});

test('a malformed model keeps its last verification while siblings refresh and later removal still ends it',()=>{
	const key=JSON.stringify(['openai','gpt-5.4']), mini=JSON.stringify(['openai','gpt-5.4-mini']);
	const initial=mergeCatalog(null,null,1,{openai:parseOfficial('openai',standard)});
	const broken=parseOfficial('openai',standard.replace('$22.50','unknown').replace('$0.75','$1'));
	for (const data of [null,{openai:{models:{'gpt-5.4':{cost:{input:1,output:2}}}}}]) {
		const next=mergeCatalog(data,initial,2,{openai:broken});
		expect(next.prices[key]).toEqual(initial.prices[key]);
		expect(next.count).toBe(2);
		expect(next.officialStatus.openai).toBe(0);
		expect(next.prices[mini].at(-1)).toMatchObject({checked:2,rule:[{input:1}]});
		const removed=mergeCatalog(null,next,3,{openai:parseOfficial('openai',standard.replace(/^\| gpt-5\.4 .*$/m,''))});
		expect(removed.prices[key].at(-1)).toEqual({from:3,rule:null});
	}
});
test('a withdrawn official quote ends at the next verified observation',()=>{
	const all=parseOfficial('openai',standard), initial=mergeCatalog(null,null,1,{openai:all});
	const remaining=new Map(all);
	remaining.delete('gpt-5.4');
	const key=JSON.stringify(['openai','gpt-5.4']);
	const data={openai:{models:{'gpt-5.4':{cost:{input:1,output:2}}}}};
	const next=mergeCatalog(data,initial,2,{openai:remaining});
	expect(next.prices[key]).toMatchObject([{official:true,from:0},{from:2,rule:[{input:1}]}]);
	expect(next.prices[key][1].official).toBeUndefined();
	expect(mergeCatalog(null,initial,2,{openai:remaining}).prices[key].at(-1)).toEqual({from:2,rule:null});
	expect(mergeCatalog(data,initial,2,{openai:new Map()}).prices[key]).toEqual(initial.prices[key]);
});

test('official observations change history only for prices or provenance and survive outages', () => {
	const model = 'gpt-5.4-mini', key = JSON.stringify(['openai',model]);
	const data = (input:number) => ({openai:{models:{[model]:{cost:{input,output:4.5,cache_read:0.075}}}},other:{models:{[model]:{cost:{input:8,output:9}}}}});
	const official = {openai:parseOfficial('openai',standard)};
	const initial = mergeCatalog(data(0.75),null,1);
	const fresh = mergeCatalog(data(0.75),initial,2,official);
	const changed = mergeCatalog(data(1),fresh,3,official);
	expect(fresh.prices[key][1]).toMatchObject({from:2,checked:2,conflict:false});
	expect(changed.prices[key]).toMatchObject([{from:0},{from:2,checked:3,conflict:true}]);
	expect(changed.prices[JSON.stringify(['other',model])][0].rule[0].input).toBe(8);
	const stale = mergeCatalog(data(9),changed,4,{});
	expect(stale.prices[key]).toEqual(changed.prices[key]);
	expect(stale.officialStatus.openai).toBe(0);
	const partial = mergeCatalog(null,stale,5,official);
	expect(partial.prices[key][1].checked).toBe(5);
	expect(partial.count).toBe(changed.count);
	expect(partial.referenceUpdated).toBe(4);
	expect(()=>mergeCatalog(null,partial,6,{})).toThrow();
});
