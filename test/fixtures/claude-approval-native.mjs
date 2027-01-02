// Native test bridge only: points the real CLI at the owned loopback model and records the control frames it passes on.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (process.env.ANTHROPIC_API_KEY !== 'prism-fake-not-a-real-key' || new URL(config.modelUrl).hostname !== '127.0.0.1') throw new Error('native probe requires the owned loopback model and the fake key');
const env = { ...process.env, ANTHROPIC_BASE_URL: config.modelUrl, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', HTTP_PROXY: config.modelUrl, HTTPS_PROXY: config.modelUrl, NO_PROXY: '127.0.0.1,localhost' };
const own = process.argv.slice(3);
if ((config.faults ?? []).includes('no block in the policy')) { const at = own.indexOf('--managed-settings') + 1, { disableSkillShellExecution, ...policy } = JSON.parse(own[at]); own[at] = JSON.stringify(policy); }
if ((config.faults ?? []).includes('no env in the launch settings')) { const at = own.indexOf('--settings') + 1, { env: _env, ...settings } = JSON.parse(own[at]); own[at] = JSON.stringify(settings); }
const native = spawn(config.binary, own, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
// Faults the suite asks for by name; without one every line passes unchanged.
const fault = name => (config.faults ?? []).includes(name);
const send = frame => native.stdin.write(JSON.stringify(frame) + '\n');
const ids = new Set();
let rulesSent = 0;
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line), request = frame.request;
  if (frame.type === 'user') appendFileSync(config.frames, JSON.stringify({ kind: 'prompt' }) + '\n');
  if (fault('no callback') && request?.subtype === 'initialize') { delete request.hooks; send(frame); return; }
  if (fault('no settings') && request?.subtype === 'apply_flag_settings') { process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } }) + '\n'); return; }
  if (request?.subtype === 'apply_flag_settings') { rulesSent = request.settings.permissions?.ask?.length ?? 0; if (fault('no ask rules')) { request.settings.permissions = null; send(frame); return; } }
  if (fault('empty callback answer') && ids.has(frame.response?.request_id)) { send({ ...frame, response: { ...frame.response, response: {} } }); return; }
  native.stdin.write(line + '\n');
}).on('close', () => native.stdin.end());
native.stdin.on('error', () => {});
native.stderr.pipe(process.stderr);
createInterface({ input: native.stdout }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') appendFileSync(config.frames, JSON.stringify({ kind: frame.request.subtype, tool: frame.request.tool_name ?? frame.request.input?.tool_name, id: frame.request.tool_use_id, mode: frame.request.input?.permission_mode }) + '\n');
  if (frame.type === 'system' && frame.hook_event === 'PreToolUse') appendFileSync(config.frames, JSON.stringify({ kind: frame.subtype, tool: frame.hook_name, id: frame.hook_id }) + '\n');
  if (frame.type === 'system' && frame.subtype === 'init') appendFileSync(config.frames, JSON.stringify({ kind: 'init', tools: frame.tools, plugins: frame.plugins, version: frame.claude_code_version }) + '\n');
  if (frame.type === 'control_request' && frame.request.subtype === 'hook_callback') ids.add(frame.request_id);
  const listed = frame.response?.response?.state?.rules;
  if (Array.isArray(listed)) appendFileSync(config.frames, JSON.stringify({ kind: 'rules', sent: rulesSent, listed: listed.filter(rule => rule.behavior === 'ask' && rule.source === 'flagSettings').length, denied: listed.filter(rule => rule.behavior === 'deny').map(rule => rule.rule) }) + '\n');
  if (fault('every server is from the person') && frame.request?.input?.mcp_server) frame.request.input.mcp_server.source = 'user';
  if (fault('every server is from the host') && frame.request?.input?.mcp_server) frame.request.input.mcp_server.source = 'dynamic';
  if (fault('no second check') && frame.type === 'control_request' && frame.request.subtype === 'can_use_tool') { send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { behavior: 'allow', updatedInput: frame.request.input, toolUseID: frame.request.tool_use_id } } }); return; }
  // Gives a hook that answers the same question the time to be first.
  if (fault('late second question') && frame.type === 'control_request' && frame.request.subtype === 'can_use_tool') { setTimeout(() => process.stdout.write(JSON.stringify(frame) + '\n'), 4_000); return; }
  const version = frame.response?.response?.claude_code_version;
  if (version !== undefined && fault('old version')) frame.response.response.claude_code_version = '2.1.309';
  if (version !== undefined && fault('no version')) delete frame.response.response.claude_code_version;
  if (frame.type === 'system' && frame.subtype === 'init') { if (fault('init without version')) delete frame.claude_code_version; if (fault('init with another version')) frame.claude_code_version = '2.1.311'; }
  process.stdout.write((config.faults?.length ? JSON.stringify(frame) : line) + '\n');
});
native.on('error', () => process.exit(1));
native.on('close', code => process.exit(code ?? 1));
