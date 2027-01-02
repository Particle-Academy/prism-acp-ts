/**
 * Which tools a session asks about: the ones the host names, or every tool except the ones it names.
 *
 * "Every tool except" has the same two checks as a list of names. The callback has no matcher, so each call reaches it. For
 * the second check the CLI needs ask rules, and a rule can only name tools: there is no "not". It can end in `*`, though, so
 * {@link everyNameExcept} writes down all other names by their beginnings (`A*`, `C*`, `Ba*` and so on, without `Bash`).
 * An excepted tool has no rule of ours, and the person's own rules decide about it.
 *
 * Measured on claude-code 2.1.310 and 2.1.358: such a rule is case-sensitive, `*` also stands for nothing, a rule for
 * built-in tools never matches an MCP tool, and one that begins with a small letter and has no `_` is dropped (`a*`, `code`).
 * A full name such as `memory_write` is kept and stands for that tool.
 */

/** A tool name that could widen the callback's matcher (a regex) is refused. */
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/**
 * Earlier names of tools of the CLI. A call, its hooks and `can_use_tool` carry the present name, whichever the model used.
 * There are two kinds. Names the CLI rewrites in a rule, found by giving every name in the files of 2.1.310 and 2.1.354 as
 * an ask rule and reading back the CLI's list: all but the last pair, the same on both, except `ProposeGoal`, which only
 * 2.1.354 rewrites. And aliases a tool declares, which count for a call and not for a rule: `RunWorkflow` is the only one
 * that is not of the first kind as well. Found by reading the declarations in the file of 2.1.310, whose code is readable,
 * and by letting a model call every one of those names on both. The list can be incomplete: a tool that was not available
 * in those sessions can have an alias on 2.1.354 that neither way shows.
 */
const RENAMED_TOOLS: ReadonlyMap<string, string> = new Map([
  ['Task', 'Agent'], ['KillShell', 'TaskStop'], ['KillBash', 'TaskStop'], ['ListPeers', 'ListAgents'], ['Brief', 'SendUserMessage'], ['ProposeGoal', 'SetGoal'],
  ['ListMcpResources', 'ListMcpResourcesTool'], ['ReadMcpResource', 'ReadMcpResourceTool'], ['ReadMcpResourceDir', 'ReadMcpResourceDirTool'],
  ['RunWorkflow', 'Workflow'],
]);

/** The tools that are asked about: those the host names, and the present name of each that was renamed. Each once. */
export function approvalTools(tools: readonly string[]): readonly string[] {
  if (!Array.isArray(tools) || tools.length === 0) throw new Error('permission prompts need at least one tool name');
  for (const t of tools) if (typeof t !== 'string' || !TOOL_NAME.test(t)) throw new Error(`refusing tool name ${JSON.stringify(t)}: a tool name is a single identifier`);
  return Object.freeze([...new Set([...tools, ...tools.flatMap(tool => RENAMED_TOOLS.get(tool) ?? [])])]);
}

/**
 * Tools the CLI offers only to a host that answers `can_use_tool`. They stay out of the model's list, as without
 * permission prompts, unless the host names them in `permissionPrompts.tools` or `permissionPrompts.offer`.
 */
const HOST_ONLY_TOOLS = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'] as const;
export function approvalWithheldTools(tools: readonly string[]): readonly string[] {
  return HOST_ONLY_TOOLS.filter(tool => !tools.includes(tool));
}

/** An MCP server of the person's own, from the user scope of Claude Code. */
export interface UserMcpServer { readonly name: string; readonly from: 'user' }

/**
 * Calls are denied because their names were excepted for another MCP server (`ProblemDetail.mcpServer`). The session goes on.
 * Both texts are the CLI's, made safe to show: signs that are not seen are marked `<U+XXXX>`, and the length is bounded.
 */
export interface McpServerProblem {
  readonly code: 'excepted_name_of_another_server';
  /** The name of the server the calls go to; from the tool name when the CLI gave none. */
  readonly server: string;
  /** Where the CLI says the server is from, for example `project`; null when it did not say. */
  readonly source: string | null;
}

/** The tools nobody is asked about; every other one is. */
export interface ToolsExcept {
  /** Names of Claude Code's own tools. An earlier name and the present one stand for the same tool. */
  readonly tools?: readonly string[];
  /**
   * `'all'`: no MCP tool is asked about, wherever its server comes from. Otherwise single servers and single tools by full
   * name (`mcp__docs__search`). A plain name counts only for a server the host passes in `mcpServers`, `from: 'user'` only
   * for one in the person's user scope. Calls to another server with such a name are denied without a question.
   */
  readonly mcp?: 'all' | { readonly servers?: readonly (string | UserMcpServer)[]; readonly tools?: readonly string[] };
}
/** Tools that `toolsExcept` can hand to the model; they are asked about. */
export type OfferedTool = 'EnterPlanMode' | 'ExitPlanMode';

/**
 * 'ask' only if one of the scope's own rules stands for the name. The other calls are denied: 'uncovered' when no rule can
 * stand for the name, 'other-server' when the name was excepted for another MCP server.
 */
export type ScopeVerdict = 'ask' | 'exempt' | 'uncovered' | 'other-server';

export interface ApprovalScope {
  /** The matcher of the callback; undefined: every call. */
  readonly matcher: string | undefined;
  /** The ask rules of the second check. */
  readonly rules: readonly string[];
  /** Whether a call of this tool can reach the callback. */
  includes(tool: string): boolean;
  /** Whether one of `rules` stands for the name. */
  covers(tool: string): boolean;
  /** What becomes of a call. `server` is what the CLI says about the MCP server behind it. */
  verdict(tool: string, server?: unknown): ScopeVerdict;
}

/** More rules than this are refused before the CLI starts: the CLI goes through them at each call. */
export const MAX_ASK_RULES = 40_000;
/** The letters a name can have for the second check to cover it; the CLI replaces others in the names of MCP tools. */
const LETTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'];
const SMALL = /^[a-z]/;
const COVERED = /^(?:[A-Z0-9_-][A-Za-z0-9_-]*|mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+)$/;
/** Names with a small first letter that an ask rule can stand for when it holds the full name; without a `_` the CLI drops it. */
const COVERED_IN_FULL = /^(?!mcp_)[a-z][A-Za-z0-9-]*_[A-Za-z0-9_-]*$/;
const MAX_NAME = 200;
/** A server or tool name in which `__` cannot be read in two ways. */
const MCP_PART = '[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*';
const MCP_SERVER = new RegExp(`^${MCP_PART}$`);
const MCP_TOOL = new RegExp(`^mcp__(${MCP_PART})__${MCP_PART}_?$`);

function tooMany(): Error {
  return new Error(`permissionPrompts.toolsExcept needs more than ${MAX_ASK_RULES} rules: except a whole MCP server or mcp: 'all' instead of many full tool names`);
}

/**
 * Rules for every name that begins with `root`, except `names` and everything that begins with one of `closed`.
 * Walks the letters of the excepted names: wherever another letter follows, one rule covers all names from there on.
 */
function everyNameExcept(root: string, names: ReadonlySet<string>, closed: ReadonlySet<string>, single: (name: string) => boolean, out: string[]): void {
  const beginnings = new Set([root]);
  for (const name of [...names, ...closed]) for (let length = root.length + 1; length <= name.length; length++) beginnings.add(name.slice(0, length));
  for (const beginning of beginnings) {
    if (closed.has(beginning)) continue;
    if (!names.has(beginning) && single(beginning)) out.push(beginning);
    for (const letter of LETTERS) {
      const next = beginning + letter;
      // The CLI drops a rule such as `a*`, which begins with a small letter; such a name is denied by the callback.
      if (!beginnings.has(next) && !(root === '' && SMALL.test(next))) out.push(`${next}*`);
    }
    if (out.length > MAX_ASK_RULES) throw tooMany();
  }
}

/**
 * Whether one of `rules` stands for the name of a tool. Read from the rules themselves, not from what they were made of:
 * a question without a rule behind it is not checked a second time. Stricter than the CLI where the two could differ.
 */
function coveredBy(rules: readonly string[]): (tool: string) => boolean {
  const exact = new Set<string>(), beginnings = new Set<string>(), inside: Array<readonly [string, string]> = [];
  for (const rule of rules) {
    const [start, middle, ...rest] = rule.split('*') as [string, ...string[]];
    if (middle === undefined) exact.add(rule);
    else if (middle === '') beginnings.add(start);
    else if (rest.length === 1 && rest[0] === '') inside.push([start, middle]);
  }
  return tool => {
    if (tool.length > MAX_NAME) return false;
    if (exact.has(tool)) return COVERED.test(tool) || COVERED_IN_FULL.test(tool);
    if (!COVERED.test(tool)) return false;
    for (let length = 1; length <= tool.length; length++) if (beginnings.has(tool.slice(0, length))) return true;
    return inside.some(([start, middle]) => tool.startsWith(start) && tool.includes(middle, start.length));
  };
}

function listOf(value: unknown, where: string): readonly unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`permissionPrompts.${where} must be a list`);
  return value;
}
function fields(value: unknown, known: readonly string[], where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`permissionPrompts.${where} must be an object`);
  for (const key of Object.keys(value)) if (!known.includes(key)) throw new Error(`permissionPrompts.${where} has an unknown field ${JSON.stringify(key)}`);
  return value as Record<string, unknown>;
}

/** The named tools. */
export function namedTools(tools: readonly string[]): ApprovalScope {
  const all = approvalTools(tools), set = new Set(all), covered = coveredBy(all);
  return {
    matcher: all.join('|'), rules: all,
    includes: tool => set.has(tool), covers: covered, verdict: tool => (covered(tool) ? 'ask' : 'uncovered'),
  };
}

/** Every tool except the named ones. `hostServers` are the names the host passes in `mcpServers`. */
export function everyToolExcept(except: ToolsExcept, offer: readonly OfferedTool[] | undefined, hostServers: readonly string[]): ApprovalScope {
  const given = fields(except, ['tools', 'mcp'], 'toolsExcept');
  const offered = listOf(offer, 'offer');
  for (const tool of offered) if (tool !== 'EnterPlanMode' && tool !== 'ExitPlanMode') throw new Error(`permissionPrompts.offer takes 'EnterPlanMode' and 'ExitPlanMode', not ${JSON.stringify(tool)}`);

  const names = new Set<string>();
  for (const tool of listOf(given.tools, 'toolsExcept.tools')) {
    if (typeof tool !== 'string' || !/^[A-Z][A-Za-z0-9_]*$/.test(tool) || tool.length > MAX_NAME) {
      throw new Error(`refusing tool name ${JSON.stringify(tool)} in permissionPrompts.toolsExcept.tools: it must be the single name of a tool of Claude Code; MCP tools go into mcp`);
    }
    if ((HOST_ONLY_TOOLS as readonly string[]).includes(tool)) throw new Error(`permissionPrompts.toolsExcept.tools cannot hold ${tool}: it needs the person`);
    // A renamed tool is one tool, whichever name it is given by.
    const present = RENAMED_TOOLS.get(tool) ?? tool;
    names.add(present);
    for (const [old, now] of RENAMED_TOOLS) if (now === present) names.add(old);
  }

  const all = given.mcp === 'all';
  const host = new Set<string>(), user = new Set<string>(), fullNames = new Map<string, string>();
  if (!all && given.mcp !== undefined) {
    const mcp = fields(given.mcp, ['servers', 'tools'], 'toolsExcept.mcp');
    for (const entry of listOf(mcp.servers, 'toolsExcept.mcp.servers')) {
      const own = typeof entry === 'string' ? undefined : fields(entry, ['name', 'from'], 'toolsExcept.mcp.servers');
      const name = own === undefined ? entry : own.name;
      if (own !== undefined && own.from !== 'user') throw new Error("permissionPrompts.toolsExcept.mcp.servers: from can only be 'user'");
      if (typeof name !== 'string' || !MCP_SERVER.test(name) || name.length > MAX_NAME) {
        throw new Error(`refusing MCP server name ${JSON.stringify(name)}: letters, digits, - and single _ between them`);
      }
      (own === undefined ? host : user).add(name);
    }
    for (const name of listOf(mcp.tools, 'toolsExcept.mcp.tools')) {
      const server = typeof name === 'string' && name.length <= MAX_NAME ? MCP_TOOL.exec(name)?.[1] : undefined;
      if (server === undefined) throw new Error(`refusing MCP tool name ${JSON.stringify(name)}: it must be the full name mcp__server__tool, each part of letters, digits, - and single _`);
      fullNames.set(name as string, server);
    }
  }

  const rules: string[] = [];
  everyNameExcept('', names, new Set(), name => name !== '' && !SMALL.test(name), rules);
  const servers = new Set([...host, ...user]);
  if (!all) {
    if (servers.size === 0 && fullNames.size === 0) rules.push('mcp__*');
    else {
      // A rule that is only the name of a server stands for all of its tools, so none is written for a beginning that is one.
      everyNameExcept('mcp__', new Set([...fullNames].filter(([, server]) => !servers.has(server)).map(([name]) => name)), new Set([...servers].map(name => `mcp__${name}__`)), name => /^mcp__.+?__./.test(name), rules);
      // `mcp__docs__a__b` can be a tool of a server `docs__a` as well: asked about.
      for (const name of servers) rules.push(`mcp__${name}___*`, `mcp__${name}__*__*`);
    }
  }
  if (rules.length > MAX_ASK_RULES) throw tooMany();
  Object.freeze(rules);

  const covered = coveredBy(rules);
  const passed = new Set(hostServers);
  /** Where the CLI says the server is from. Nothing is read from the name of the tool alone. */
  const from = (server: unknown, name: string): 'host' | 'user' | 'other' => {
    const { name: reported, source } = (typeof server === 'object' && server !== null ? server : {}) as { name?: unknown; source?: unknown };
    if (reported !== name) return 'other';
    return source === 'dynamic' && passed.has(name) ? 'host' : source === 'user' ? 'user' : 'other';
  };
  return {
    matcher: undefined, rules,
    includes: tool => tool !== '',
    covers: covered,
    verdict: (tool, server) => {
      if (tool.startsWith('mcp__')) {
        if (all) return 'exempt';
        if (tool.length > MAX_NAME || !COVERED.test(tool)) return 'uncovered';
        const parts = MCP_TOOL.exec(tool);
        if (parts !== null) {
          const name = parts[1]!, source = from(server, name);
          if ((source === 'host' && (host.has(name) || fullNames.has(tool))) || (source === 'user' && user.has(name))) return 'exempt';
        }
        // No rule stands for an excepted name, whichever server has it.
        return covered(tool) ? 'ask' : 'other-server';
      }
      if (names.has(tool)) return 'exempt';
      return covered(tool) ? 'ask' : 'uncovered';
    },
  };
}
