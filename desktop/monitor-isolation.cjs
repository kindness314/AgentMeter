const path = require('node:path').win32;
const sensitive = new Set(['save','copy','restore','chooseBackupCopy','disableBackupCopy','backup']);

async function authorize(name, consent, valid) {
	if (!valid()) throw Error('Unauthorized frame');
	if (!sensitive.has(name)) return;
	if (await consent(name) === false || !valid()) throw Error('MONITOR_CONSENT_DENIED');
}

function collectorCommand(programFiles) {
	if (!programFiles || !/^[a-z]:\\/i.test(programFiles)) throw Error('Collector unavailable');
	return [path.join(programFiles,'AgentMeterCollector','Collector.exe'),'client'];
}

function settingsFrame(kind, text) {
	if (!['desktop','renderer','prices'].includes(kind) || Buffer.byteLength(text) > (kind === 'prices' ? 32 << 20 : 1 << 20)) {
		throw Error('Invalid collector settings');
	}
	return `!${kind} ${Buffer.from(text).toString('base64')}\n`;
}
module.exports = { authorize, collectorCommand, settingsFrame };
