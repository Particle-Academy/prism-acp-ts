import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Which plugins a session with `permissionPrompts` may load. A plugin can hold a module, whose code takes part in the
 * decision about a tool call, so only plugins the host names are allowed.
 *
 *  1. At launch the CLI gets a host policy. With a policy in force it puts its own guard first, which keeps ask rules,
 *     denials and this driver's callback in effect whatever a module answers. The policy also holds the host's list of
 *     marketplaces (`strictKnownMarketplaces`, empty unless the host gives one): plugins of other marketplaces and of
 *     every skills folder are not loaded at all.
 *  2. The policy also carries a deny rule with a random name. The CLI has to list it as a rule of a policy
 *     (`list_permission_rules`, source `policySettings`) before the first prompt goes out and again before each yes is
 *     passed on. That shows which policy the CLI took, which the guard's own entry in `system/init` does not. It does
 *     not show that the rules of a policy are enforced: a policy that tells the guard to give way looks the same here.
 *  3. Every `system/init` is compared with what the host permitted, by real path and source, never by name. The CLI
 *     sends one before the first question of each prompt, so a plugin that appears between prompts is seen as well.
 *
 *  4. With `shellLines: 'block'` the driver's two settings must be the effective ones, because a managed setting can
 *     outrank them. Asked for before every prompt is written, whenever the settings are sent and with 2. A session
 *     launched with 'block' has it in the policy as well, where it wins over the value of a policy it is merged with.
 *  5. A session is not resumed while its folder of modules the agent wrote itself has anything in it.
 *
 * LIMIT of 3: the code of a module runs when the CLI loads it, before `system/init`. The comparison ends the session
 * before a tool call is decided; it cannot take back what that code did. Only the list of 1, and
 * `disabled` for a plugin of a listed marketplace, keep it from being loaded.
 * Files of a permitted plugin that change later are not compared again. Where an organisation has deployed managed
 * settings, the CLI may ignore the policy of 1; 2 then ends the session, unless the host chose `continueWithoutPolicy`.
 */
export interface PluginMarketplace {
  /** For the report only; nothing is decided by it. */
  readonly name: string;
  /** The `source` object of the marketplace in the person's own user settings. */
  readonly source: Readonly<Record<string, unknown>>;
}

export interface PluginPermissions {
  /**
   * Marketplaces of the person's user settings that may be used, never taken from the workspace. Default: none.
   */
  readonly marketplaces?: readonly PluginMarketplace[];
  /**
   * Plugins to switch off, as `name@marketplace`: those a project enables and the person does not. They go into the
   * launch settings, which outrank the project's; in the launch policy the CLI does not act on them (2.1.310, 2.1.354).
   * One that is loaded all the same ends the session, also when `allowed` names it.
   */
  readonly disabled?: readonly string[];
  /** Installed plugins that may be loaded, by folder and by source as `system/init` names it (`name@marketplace`). */
  readonly allowed?: readonly { readonly path: string; readonly source: string }[];
  /**
   * What happens when the CLI does not list the launch policy, as on a machine with managed settings that replace it.
   * Default false: the session ends before the first prompt. true: it goes on without what `unprotected` names, as long
   * as the CLI's own guard is there; it is reported once as a recoverable problem. Only for a host that has looked at
   * the machine's managed settings itself. Nothing in this package sets it.
   */
  readonly continueWithoutPolicy?: boolean;
}

export type PluginGuardCode = 'host_plugin_dir_in_workspace' | 'host_plugin_dir_unusable' | 'dev_mods_present_on_resume';

/**
 * Why the launch policy is not what protects this session. These strings are stable.
 *
 *  - `our_policy_not_in_force`: at the start the CLI does not list the rule of the launch policy as a policy's rule, or
 *    does not answer. Another policy replaced ours or the CLI ignored the flag; both look the same from here. This is
 *    known before the first prompt, and whether the CLI's guard is there only after it.
 *  - `policy_displaced`: the rule was listed at the start and is not any more.
 *  - `guard_absent`: `system/init` does not show the CLI's guard.
 *
 * A policy that is listed and tells the guard to give way is not detected, and no reason stands for it.
 */
export type PluginGuardReason = 'our_policy_not_in_force' | 'policy_displaced' | 'guard_absent';

/**
 * What a session has to do without when the launch policy is not in force. `skill_shell_block` is named with
 * `shellLines: 'run'` only; with 'block' a session in which the block does not hold ends.
 */
export type PluginUnprotected = 'marketplace_list' | 'dev_mods_block' | 'skill_shell_block';

/**
 * Why a session was ended because of its plugins, or, in a recoverable report, what it goes on without.
 *
 * `skill_shell_not_blocked`: with `shellLines: 'block'` the CLI does not confirm that shell lines of skills are blocked
 * in effect. It is asked before each prompt is written, so that prompt was not sent.
 */
export interface PluginProblem {
  readonly code: 'plugin_not_allowed' | 'plugin_guard_not_effective' | 'skill_shell_not_blocked';
  /** Set with `plugin_guard_not_effective`. */
  readonly reason?: PluginGuardReason;
  /** Set with `our_policy_not_in_force`. */
  readonly unprotected?: readonly PluginUnprotected[];
  /** The plugin that is not permitted, with its real path when it has one. As the CLI names it: escape it before showing it. */
  readonly plugin?: { readonly name: string; readonly path: string; readonly source: string };
}

/**
 * With `permissionPrompts` a session was refused because of its plugins. `start()` throws it before anything is started
 * ({@link PluginGuardCode}); `prompt()` throws it on a session that ended for a {@link PluginProblem}, which is then in
 * `problem`. Either way that prompt was not sent, so none of its tools ran.
 */
export class PluginGuardError extends Error {
  override readonly name = 'PluginGuardError';
  readonly noToolRan = true;
  constructor(readonly code: PluginGuardCode | PluginProblem['code'], message: string, readonly problem?: PluginProblem) { super(message); }
}

export interface DroppedMarketplace { readonly name: string; readonly reason: 'in_workspace' | 'not_resolved' | 'unsupported_source' }

/** What the session was started with; paths are real paths. */
export interface PluginGuard {
  readonly pluginDirs: readonly string[];
  readonly allowed: readonly { readonly path: string; readonly source: string }[];
  readonly marketplaces: readonly Readonly<Record<string, unknown>>[];
  readonly dropped: readonly DroppedMarketplace[];
  readonly disabled: readonly string[];
  readonly continueWithoutPolicy: boolean;
  /** The deny rule of the launch policy: a tool name that does not exist, new for every start. */
  readonly rule: string;
}

/** The entry of `system/init` that shows the CLI's own guard is in place. */
const GUARD = 'cc-plugin-sec-default@builtin';
const BUILTIN = /^[a-z0-9-]+@builtin$/;
const SOURCE = /^[^@\s]+@[^@\s]+$/;

/**
 * Resolve what the host passed. `cwd` is the workspace, `configDir` the CLI's configuration folder: the agent's own
 * modules (`dev-mods`) live there. These are the folders the driver knows the agent writes to; it cannot know others.
 */
export function pluginGuard(pluginDirs: readonly string[], permissions: PluginPermissions, cwd: string, configDir: string): PluginGuard {
  const writable = [real(cwd) ?? resolve(cwd), join(real(configDir) ?? resolve(configDir), 'dev-mods')].flatMap(folder => [folder, real(folder) ?? folder]);
  const inWorkspace = (path: string) => writable.some(folder => inside(path, folder) || inside(folder, path));
  const dirs = pluginDirs.map(given => {
    const path = real(given);
    if (path === null || !isFolder(path)) throw new PluginGuardError('host_plugin_dir_unusable', `with permissionPrompts a plugin directory must be an existing folder: ${quoted(given)}`);
    if (inWorkspace(path)) throw new PluginGuardError('host_plugin_dir_in_workspace', `a plugin directory must not lie in a folder the agent writes to: ${quoted(given)} is ${quoted(path)}`);
    return path;
  });
  const marketplaces: Record<string, unknown>[] = [], dropped: DroppedMarketplace[] = [];
  for (const { name, source } of permissions.marketplaces ?? []) {
    const kind = isRecord(source) ? source.source : undefined;
    if (kind === 'directory' || kind === 'file') {
      const path = typeof source.path === 'string' && isAbsolute(source.path) ? real(source.path) : null;
      if (path === null) dropped.push({ name, reason: 'not_resolved' });
      else if (inWorkspace(path)) dropped.push({ name, reason: 'in_workspace' });
      else marketplaces.push({ source: kind, path });
    } else if ((kind === 'github' && isText(source.repo)) || ((kind === 'git' || kind === 'url') && isText(source.url)) || (kind === 'npm' && isText(source.package))) {
      marketplaces.push({ ...source });
    } else dropped.push({ name, reason: 'unsupported_source' });
  }
  const allowed = (permissions.allowed ?? []).flatMap(({ path, source }) => {
    const found = isText(path) && isAbsolute(path) ? real(path) : null;
    return found === null || !isText(source) || !SOURCE.test(source) || inWorkspace(found) ? [] : [{ path: found, source }];
  });
  return Object.freeze({ pluginDirs: Object.freeze(dirs), allowed: Object.freeze(allowed), marketplaces: Object.freeze(marketplaces), dropped: Object.freeze(dropped), disabled: Object.freeze([...permissions.disabled ?? []]), continueWithoutPolicy: permissions.continueWithoutPolicy === true, rule: `PrismPolicy_${randomBytes(16).toString('hex')}` });
}

/**
 * Refuse to resume a session whose folder of modules the agent wrote itself is there and not empty: the CLI loads them
 * with the session. A folder that cannot be read counts as not empty.
 */
export function refuseDevMods(configDir: string, sessionId: string): void {
  const folder = join(configDir, 'dev-mods', sessionId);
  try { lstatSync(folder); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return; }
  try { if (readdirSync(folder).length === 0) return; } catch { /* not readable, or not a folder */ }
  throw new PluginGuardError('dev_mods_present_on_resume', `the session has modules of its own that would be loaded with it: ${quoted(folder)}`);
}

/**
 * What the answer to `list_permission_rules` shows: 'listed' the launch policy's rule as a policy's, 'other' a complete
 * list without it, 'unusable' anything else. A CLI that takes permission rules from managed settings only ignores the
 * ask rule of the second check, so that is unusable as well. Nothing else of the answer is read.
 */
export function policyState(answer: unknown, guard: PluginGuard): 'listed' | 'other' | 'unusable' {
  const state = isRecord(answer) ? answer.state : undefined;
  if (!isRecord(state) || !Array.isArray(state.rules) || state.managedOnly !== false) return 'unusable';
  return state.rules.some(rule => isRecord(rule) && rule.rule === guard.rule && rule.source === 'policySettings' && rule.behavior === 'deny' && rule.notInEffect !== true) ? 'listed' : 'other';
}

/** Checked at construction, so that a wrong option is refused before anything starts. */
export function pluginPermissions(value: unknown): PluginPermissions {
  if (value === undefined) return {};
  const list = (entry: unknown, fits: (item: Record<string, unknown>) => boolean) => entry === undefined || (Array.isArray(entry) && entry.every(item => isRecord(item) && fits(item)));
  if (!isRecord(value) || !list(value.marketplaces, item => isText(item.name) && isRecord(item.source)) || !list(value.allowed, item => isText(item.path) && isAbsolute(item.path as string) && isText(item.source))
    || (value.disabled !== undefined && !(Array.isArray(value.disabled) && value.disabled.every(id => typeof id === 'string' && SOURCE.test(id))))
    || (value.continueWithoutPolicy !== undefined && typeof value.continueWithoutPolicy !== 'boolean')) {
    throw new Error('permissionPrompts.plugins must be { marketplaces?: { name, source }[], allowed?: { path, source }[], disabled?: "name@marketplace"[], continueWithoutPolicy?: boolean } with absolute paths');
  }
  return structuredClone(value) as PluginPermissions;
}

/**
 * The value of `--managed-settings`, the launch policy an embedding host may give the CLI. The sandbox value is always
 * in it: it is wanted for the whole session, and it is one of the values that count as a policy on every supported CLI.
 */
export function pluginPolicyJson(guard?: PluginGuard, blockSkillShell = false): string {
  return JSON.stringify({ sandbox: { autoAllowBashIfSandboxed: false }, ...(guard === undefined ? {} : { permissions: { deny: [guard.rule] } }), strictKnownMarketplaces: guard?.marketplaces ?? [], ...(blockSkillShell ? { disableSkillShellExecution: true } : {}) });
}

/** What the launch settings (`--settings`) say about plugins. */
export function pluginLaunchSettings(guard?: PluginGuard | null): Record<string, unknown> {
  return guard?.disabled.length ? { enabledPlugins: Object.fromEntries(guard.disabled.map(id => [id, false])) } : {};
}

/** Compare a `system/init` with what the host permitted. null when everything in it is allowed. */
export function pluginProblem(init: Readonly<Record<string, unknown>>, guard: PluginGuard): (PluginProblem & { readonly message: string }) | null {
  const plugins = Array.isArray(init.plugins) ? init.plugins as unknown[] : [];
  const guarded = plugins.some(plugin => isRecord(plugin) && plugin.path === 'builtin' && plugin.source === GUARD);
  if (!guarded) return { code: 'plugin_guard_not_effective', reason: 'guard_absent', message: 'Claude does not report its plugin guard; the session was ended' };
  for (const plugin of plugins) {
    const { name, path, source } = isRecord(plugin) ? plugin : {} as Record<string, unknown>;
    if (path === 'builtin' && typeof source === 'string' && BUILTIN.test(source)) continue;
    const found = typeof path === 'string' && isAbsolute(path) ? real(path) : null;
    const off = typeof source === 'string' && guard.disabled.includes(source);
    if (!off && found !== null && typeof source === 'string') {
      if (source.endsWith('@inline') && guard.pluginDirs.some(folder => inside(found, folder))) continue;
      if (guard.allowed.some(entry => entry.path === found && entry.source === source)) continue;
    }
    const shown = { name: textOf(name, 200), path: textOf(found ?? path, 4096), source: textOf(source, 200) };
    const what = `${quoted(shown.name)} from ${quoted(shown.path)} (${quoted(shown.source)})`;
    return { code: 'plugin_not_allowed', plugin: shown, message: `Claude loaded a plugin the host does not permit: ${what}; the session was ended` };
  }
  return null;
}

/** Text the CLI supplied, cut to `max` characters; anything that is not text is empty. */
function textOf(value: unknown, max: number): string { return typeof value === 'string' ? value.slice(0, max) : ''; }
/** A name or path for a message: in quotes, every sign that does not print as an escape, cut to 300 characters. Never throws. */
export function quoted(value: unknown): string {
  const text = typeof value === 'string' ? value : '';
  return JSON.stringify(text.length > 300 ? `${text.slice(0, 300)}...` : text).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, sign => `\\u{${sign.codePointAt(0)!.toString(16)}}`);
}
function real(path: string): string | null {
  try { return realpathSync.native(path); } catch { return null; }
}
function isFolder(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}
function inside(path: string, folder: string): boolean {
  const way = relative(folder, path);
  return way === '' || (way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way));
}
function isText(value: unknown): value is string { return typeof value === 'string' && value !== ''; }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
