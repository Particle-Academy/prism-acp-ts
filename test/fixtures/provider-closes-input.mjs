// A provider that stops reading and exits as soon as a large message arrives. Plays the start of `claude` or of
// `codex app-server`; no model, credentials or network.
const kind = process.argv[2];
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const init = { type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000000', claude_code_version: '2.1.354', tools: [], mcp_servers: [], plugins: [{ name: 'cc-plugin-sec-default', path: 'builtin', source: 'cc-plugin-sec-default@builtin' }] };
let rest = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  rest += chunk;
  if (rest.length > 1_000_000) { process.stdin.pause(); process.exit(1); }
  const lines = rest.split('\n'); rest = lines.pop();
  for (const line of lines) {
    const frame = JSON.parse(line);
    if (kind === 'codex') {
      if (frame.method === 'initialize') send({ id: frame.id, result: { userAgent: 'fixture' } });
      if (frame.method === 'thread/start') send({ id: frame.id, result: { thread: { id: '00000000-0000-4000-8000-000000000000' }, model: 'fixture' } });
      continue;
    }
    if (frame.request?.subtype === 'initialize') send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { models: [], claude_code_version: '2.1.354' } } });
    else if (frame.request?.subtype === 'list_permission_rules') send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { state: { rules: [{ behavior: 'deny', source: 'policySettings', rule: JSON.parse(process.argv[process.argv.indexOf('--managed-settings') + 1]).permissions.deny[0] }], managedOnly: false } } } });
    else if (frame.request?.subtype === 'get_settings') send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { effective: { disableSkillShellExecution: true, sandbox: { autoAllowBashIfSandboxed: false } } } } });
    else if (frame.type === 'control_request') send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } });
    if (frame.type === 'user') {
      send(init);
      send({ type: 'control_request', request_id: 'q', request: { subtype: 'hook_callback', callback_id: 'prism-acp-approval', input: { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'a', content: 'x'.repeat(12_000_000) }, tool_use_id: 't1', permission_mode: 'default' }, tool_use_id: 't1' } });
    }
  }
});
