const { timingSafeEqual } = require('node:crypto');
const { createServer } = require('node:http');
const { tools } = require('./monitor-hud.cjs');

// Project individual counters only. Never serialize the worker, HUD or billing objects.
function counters(row) {
	return {total:row.total, input:row.input, output:row.output, known:row.known, requests:row.requests,
		errors:row.errors, sessions:row.sessionCount, active:row.active, waiting:row.waiting,
		unverified:row.unverified, failed:row.failed};
}

function status(summary, inclusiveInput) {
	const usage = {}, byTool = {};
	for (const row of summary.tools) {
		if (!tools.includes(row.tool)) continue;
		byTool[row.tool] = counters(row);
		if (!row.count && !row.errors) continue;
		// BotHeart adds prompt + completion, and computes success from calls / (calls + errors).
		const cached = row.cacheRead ?? 0;
		const prompt = (row.input ?? 0) + (inclusiveInput(row.tool) ? 0 : cached + (row.cacheWrite ?? 0));
		usage[row.tool] = {prompt,completion:row.output ?? 0,cached_prompt:cached,calls:row.requests-row.errors,errors:row.errors};
	}
	const {five,fiveOutput,hour,day,speed} = summary.live;
	return {version:1,generated_at:summary.generatedAt,services:{llm:{usage},omp_see:{status:summary.status,
		today:{from:summary.from,to:summary.to,...counters(summary),carried:summary.carried},tools:byTool,
		live:{tokens_5m:five,output_5m:fiveOutput,output_per_second:speed,tokens_1h:hour,tokens_24h:day}}}};
}

function createBotHeartServer(readToday, token) {
	if (!token) return;
	if (!/^[\x21-\x7e]{32,256}$/.test(token)) {
		console.warn('BotHeart 接口未启用，请使用 32 至 256 位无空格的 ASCII 密钥。');
		return;
	}
	const expected = Buffer.from(`Bearer ${token}`);
	const server = createServer(async (req,res) => {
		res.setHeader('Cache-Control','no-store');
		res.setHeader('Content-Type','application/json; charset=utf-8');
		const error = (code,reason) => res.writeHead(code).end(JSON.stringify({error:reason}));
		if (req.headers.origin !== undefined || req.headers.host !== `127.0.0.1:${server.address()?.port}`) return error(403,'forbidden');
		if (req.url !== '/api/botheart/v1/status') return error(404,'not_found');
		if (req.method !== 'GET') {
			res.setHeader('Allow','GET');
			return error(405,'method_not_allowed');
		}
		const auth = Buffer.from(req.headers.authorization ?? '');
		if (auth.length !== expected.length || !timingSafeEqual(auth,expected)) {
			res.setHeader('WWW-Authenticate','Bearer');
			return error(401,'unauthorized');
		}
		try {
			const summary = await readToday();
			if (!summary.live || summary.status === 'stopped') return error(503,'unavailable');
			const { inclusiveInput } = await import('../web/pricing.js');
			res.end(JSON.stringify(status(summary,inclusiveInput)));
		} catch { error(503,'unavailable'); }
	});
	return server;
}

module.exports = { createBotHeartServer };
