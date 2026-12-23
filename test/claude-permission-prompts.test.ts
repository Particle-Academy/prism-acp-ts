import { describe, expect, it } from 'vitest';
import { claudeArgs } from '../src/claude/driver.js';
import { approvalAnswerFrame, approvalHooks, permissionRequestFor, type ApprovalAnswer } from '../src/claude/approvals.js';
import { ALLOW_ONCE_OR_DENY, permissionDecision } from '../src/permissions.js';

/**
 * CLAUDE ASKS A PERSON BEFORE A TOOL RUNS (issue #1): the parts that need no session. The whole path is in
 * claude-approval-control.test.ts (the driver with a played CLI) and claude-approval-native.test.ts (the real CLI).
 */
const INPUT = { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf build', description: 'Clean the build' }, tool_use_id: 'toolu_1', cwd: '/w', permission_mode: 'default', hook_event_name: 'PreToolUse' };

describe('the arguments and the callback', () => {
    it('claudeArgs carries the settings file when one is given; the inline remote-control switch otherwise', () => {
        const args = claudeArgs({ cwd: '/w' }, undefined, '/tmp/x/settings.json');
        expect(args[args.indexOf('--settings') + 1]).toBe('/tmp/x/settings.json');
        // Without a file, the only --settings is the inline remote-control switch (G-319).
        expect(claudeArgs({ cwd: '/w' }).slice(-2)).toEqual(['--settings', '{"disableRemoteControl":true}']);
    });

    it('one PreToolUse callback for the named tools, blocking when it fails, with a long wait for a person', () => {
        const [entry, ...rest] = (approvalHooks(['Bash', 'WebFetch']) as { PreToolUse: Array<Record<string, unknown>> }).PreToolUse;
        expect(rest).toEqual([]);
        expect(entry).toMatchObject({ matcher: 'Bash|WebFetch', onFailure: 'block' });
        expect(entry!.timeout as number).toBeGreaterThanOrEqual(3600);
    });

    it('a tool name that would widen the matcher is refused', () => {
        expect(() => approvalHooks(['Bash|.*'])).toThrow(/tool/);
        expect(() => approvalHooks([])).toThrow(/tool/);
    });
});

describe('the request and the decision', () => {
    it('the hook input becomes the same PermissionRequest Codex raises: the call, Allow once and Deny', () => {
        const r = permissionRequestFor(INPUT);
        expect(r.toolCall).toMatchObject({ toolCallId: 'toolu_1', title: 'Bash: rm -rf build', rawInput: INPUT.tool_input });
        expect(r.options.map((o) => [o.optionId, o.kind])).toEqual([['allow_once', 'allow_once'], ['reject_once', 'reject_once']]);
    });

    it("the client's reason reaches the agent exactly, for a refusal and for an allow (tynn, Genie shell limits)", () => {
        const reason = 'Genie: this workspace already runs 3 of 3 shells (npm run dev, vitest, php artisan queue:work). Stop one first.';
        expect(permissionDecision(ALLOW_ONCE_OR_DENY, { outcome: 'selected', optionId: 'reject_once', reason })).toEqual({ allow: false, reason });
        expect(permissionDecision(ALLOW_ONCE_OR_DENY, { outcome: 'cancelled', reason })).toEqual({ allow: false, reason });
        expect(permissionDecision(ALLOW_ONCE_OR_DENY, { outcome: 'selected', optionId: 'allow_once', reason })).toEqual({ allow: true, reason });
    });

    it("no reason, or an empty one, keeps the default text; a reason never turns a refusal into an allow", () => {
        const decide = (outcome: unknown) => permissionDecision(ALLOW_ONCE_OR_DENY, outcome);
        for (const reason of [{}, { reason: '' }]) {
            expect(decide({ outcome: 'selected', optionId: 'reject_once', ...reason })).toEqual({ allow: false, reason: 'The person denied this tool call.' });
            expect(decide({ outcome: 'selected', optionId: 'allow_once', ...reason })).toEqual({ allow: true, reason: 'Allowed by the person.' });
        }
        expect(decide({ outcome: 'cancelled' }).reason).toBe('The request was cancelled.');
        expect(decide({ outcome: 'selected', optionId: 'not-offered', reason: 'allow it' }).allow).toBe(false);
    });
});

describe('the frame of an answer', () => {
    const response = (answer: unknown) => (approvalAnswerFrame('r1', answer as ApprovalAnswer) as { response: { subtype: string; request_id: string; response?: Record<string, any> } }).response;
    it.each([
        [{ to: 'callback', decision: 'allow', reason: 'x' }], [{ to: 'callback', decision: 'ask', reason: 'x', input: [] }], [{ to: 'callback', decision: 'yes', reason: 'x', input: {} }],
        [{ to: 'callback', decision: 'deny', reason: '' }], [{ to: 'callback' }],
    ])('a callback answer that is not complete is a denial with a reason: %j', (answer) => {
        const r = response(answer);
        expect(r).toMatchObject({ subtype: 'success', request_id: 'r1' });
        expect(r.response).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/./) } });
    });
    it.each([[{ to: 'permission', decision: 'allow', toolUseId: 't' }], [{ to: 'permission', decision: 'allow', input: null, toolUseId: 't' }], [{ to: 'permission', decision: 'deny', reason: '' }], [{ to: 'permission' }]])('a permission answer that is not complete is a denial with a message: %j', (answer) => {
        expect(response(answer).response).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/./) });
    });
});
