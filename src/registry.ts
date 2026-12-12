/*
 * Registries and definition-time validation. Everything that can be checked without a database
 * is checked here, so mistakes surface when the module loads rather than at request time.
 */
import type { Escalation, IssueContext, Requirement, RequirementGroup, Ticket } from './types.ts';

// Names are caller-defined; the only hard rule is that '@' is reserved for references and a
// name may not be empty. Case, dots and dashes are all allowed.
const NAME = /^[A-Za-z][A-Za-z0-9._-]{0,31}$/;

function assertName(value: unknown, where: string): asserts value is string {
  if (typeof value !== 'string' || !NAME.test(value)) {
    throw new Error(`${where}: expected a name matching ${NAME.source}, got ${String(value)}`);
  }
}

function assertKinds(list: unknown, where: string): asserts list is readonly string[] {
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${where}: anyOf must be a non-empty array`);
  for (const kind of list) assertName(kind, `${where}: anyOf entry`);
  if (new Set(list).size !== list.length) throw new Error(`${where}: anyOf contains duplicates`);
}

export interface GroupDefinition {
  anyOf: readonly string[];
  fresh?: boolean;
}

export interface SetDefinition {
  groups: readonly string[];
}

export interface GroupTable {
  readonly groups: ReadonlyMap<string, RequirementGroup>;
  readonly sets: ReadonlyMap<string, readonly string[]>;
}

export function defineVerificationGroups(definitions: Readonly<Record<string, GroupDefinition>>): ReadonlyMap<string, RequirementGroup> {
  const groups = new Map<string, RequirementGroup>();
  for (const [name, definition] of Object.entries(definitions)) {
    assertName(name, 'verification group name');
    assertKinds(definition?.anyOf, `group ${name}`);
    groups.set(name, { name, anyOf: [...definition.anyOf], ...(definition.fresh ? { fresh: true } : {}) });
  }
  return groups;
}

export function defineRequirementSets(
  definitions: Readonly<Record<string, SetDefinition>>,
  groups: ReadonlyMap<string, RequirementGroup>,
): ReadonlyMap<string, readonly string[]> {
  const sets = new Map<string, readonly string[]>();
  for (const [name, definition] of Object.entries(definitions)) {
    assertName(name, 'requirement set name');
    if (groups.has(name)) throw new Error(`requirement set ${name}: name already used by a verification group`);
    if (!Array.isArray(definition?.groups) || definition.groups.length === 0) {
      throw new Error(`requirement set ${name}: groups must be a non-empty array`);
    }
    const resolved: string[] = [];
    for (const reference of definition.groups) {
      const groupName = reference.startsWith('@') ? reference.slice(1) : reference;
      if (!groups.has(groupName)) throw new Error(`requirement set ${name}: unknown group ${reference}`);
      resolved.push(groupName);
    }
    sets.set(name, resolved);
  }
  return sets;
}

/** Turns one requirement entry into concrete groups. `@name` may be a group or a set. */
export type RequirementResolver = (requirement: Requirement) => RequirementGroup[];

export function createRequirementResolver(table: GroupTable): RequirementResolver {
  return (requirement: Requirement): RequirementGroup[] => {
    if (typeof requirement === 'string') {
      if (requirement.startsWith('@')) {
        const name = requirement.slice(1);
        const set = table.sets.get(name);
        if (set) return set.flatMap(groupName => copyGroup(table.groups.get(groupName)!));
        const group = table.groups.get(name);
        if (group) return [copyGroup(group)];
        throw new Error(`unknown requirement reference @${name}`);
      }
      assertName(requirement, 'requirement kind');
      return [{ anyOf: [requirement] }];
    }
    if (!requirement || typeof requirement !== 'object') throw new Error('requirement must be a string or { anyOf }');
    assertKinds(requirement.anyOf, 'inline requirement');
    return [{ anyOf: [...requirement.anyOf] }];
  };
}

function copyGroup(group: RequirementGroup): RequirementGroup {
  return { anyOf: [...group.anyOf], ...(group.name ? { name: group.name } : {}), ...(group.fresh ? { fresh: true } : {}) };
}

export interface ActionSpec {
  requirements?: readonly Requirement[];
  requireTarget?: boolean;
  ttlMs?: number;
  escalate?: (context: IssueContext) => Escalation | void | Promise<Escalation | void>;
  onError?: 'revoke' | 'restore';
  redeem: (payload: unknown, ticket: Ticket) => Promise<unknown>;
}

export interface NormalizedAction {
  name: string;
  requirements: readonly RequirementGroup[];
  requireTarget: boolean;
  ttlMs?: number;
  escalate?: (context: IssueContext) => Escalation | void | Promise<Escalation | void>;
  onError: 'revoke' | 'restore';
  redeem: (payload: unknown, ticket: Ticket) => Promise<unknown>;
}

export interface ActionRegistry {
  get(action: string): NormalizedAction | undefined;
  names(): string[];
  resolve(requirement: Requirement): RequirementGroup[];
}

export function defineActions(
  specifications: Readonly<Record<string, ActionSpec>>,
  table: GroupTable,
): ActionRegistry {
  const resolve = createRequirementResolver(table);
  const actions = new Map<string, NormalizedAction>();
  for (const [name, spec] of Object.entries(specifications)) {
    assertName(name, 'action name');
    if (!spec || typeof spec.redeem !== 'function') throw new Error(`action ${name}: redeem is required`);
    if (spec.requireTarget !== undefined && typeof spec.requireTarget !== 'boolean') {
      throw new Error(`action ${name}: requireTarget must be boolean`);
    }
    if (spec.ttlMs !== undefined && (!Number.isSafeInteger(spec.ttlMs) || spec.ttlMs <= 0)) {
      throw new Error(`action ${name}: ttlMs must be a positive integer`);
    }
    const requirements = (spec.requirements ?? []).flatMap((requirement, index) => {
      try {
        return resolve(requirement);
      } catch (error) {
        throw new Error(`action ${name}: requirement #${index}: ${(error as Error).message}`);
      }
    });
    actions.set(name, {
      name,
      requirements: dedupeGroups(requirements),
      requireTarget: spec.requireTarget === true,
      ...(spec.ttlMs ? { ttlMs: spec.ttlMs } : {}),
      ...(spec.escalate ? { escalate: spec.escalate } : {}),
      onError: spec.onError ?? 'revoke',
      redeem: spec.redeem,
    });
  }
  return {
    get: action => actions.get(action),
    names: () => [...actions.keys()],
    resolve,
  };
}

/** Same kind set and freshness means the same group; the first name wins. */
export function dedupeGroups(groups: readonly RequirementGroup[]): RequirementGroup[] {
  const seen = new Set<string>();
  const out: RequirementGroup[] = [];
  for (const group of groups) {
    const key = (group.fresh ? 'fresh:' : '') + [...group.anyOf].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(group);
  }
  return out;
}
