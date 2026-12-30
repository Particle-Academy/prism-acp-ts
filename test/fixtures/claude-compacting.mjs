// A stand-in for the Claude CLI that starts to compact at the first prompt and then ends, or waits to be ended, without
// another word. argv[2]: 'exit' (code 0), 'signal' (SIGTERM to itself) or 'hold'. No provider, network or credentials.
import readline from 'node:readline';
const mode = process.argv[2];
const send = (value, then) => process.stdout.write(JSON.stringify(value) + String.fromCharCode(10), then);
readline.createInterface({ input: process.stdin }).on('line', line => {
  const value = JSON.parse(line);
  if (value.type === 'control_request') send({ type: 'control_response', response: { subtype: 'success', request_id: value.request_id, response: { models: [], claude_code_version: '2.1.358' } } });
  if (value.type !== 'user') return;
  send({ type: 'system', subtype: 'status', status: 'compacting', session_id: 's', uuid: 'u' }, () => {
    if (mode === 'exit') process.exit(0);
    if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
  });
});
