const { parentPort, workerData } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const [executable, ...args] = workerData;
const { USERPROFILE, HOME, PATH, SystemRoot, TEMP, TMP } = process.env;
const child = spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
	env: { USERPROFILE, HOME, PATH, SystemRoot, TEMP, TMP } });

// Process control uses objects. Protocol lines stay strings in both directions.
child.once('spawn', () => parentPort.postMessage({pid:child.pid}));
function failed() { parentPort.postMessage({failed:true}); }
child.on('error', failed);
child.stdin.on('error', failed);
createInterface({input:child.stdout}).on('line', line => parentPort.postMessage(line));
parentPort.on('message', message => {
	if (message.kill) child.kill();
	else if (message.shutdown) child.stdin.end('{"type":"shutdown"}\n');
	else if (child.stdin.writable) child.stdin.write(message);
});
child.once('close', exitCode => {
	parentPort.postMessage({exitCode});
	parentPort.close();
});
