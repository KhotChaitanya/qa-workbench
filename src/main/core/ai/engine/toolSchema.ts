// Portable tool-parameter schema (design §3.1).
//
// Tool definitions are sent to four different provider APIs and to many
// OpenAI-compatible servers. Only this JSON Schema subset is understood by
// all of them: no $ref, anyOf/oneOf/allOf, additionalProperties, formats,
// patterns or minimums. `checkToolSpec` rejects anything else when a tool is
// registered, so a schema that one provider would refuse never ships.
//
// The app validates the model's arguments with a stricter copy of the same
// schema (`strictArgsSchema`: no extra properties anywhere) before a tool runs.

export type SubsetType = 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean';

export interface JsonSchemaSubset {
  type: SubsetType;
  description?: string;
  /** object only */
  properties?: Record<string, JsonSchemaSubset>;
  /** object only; every name must be in `properties` */
  required?: string[];
  /** array only; required for arrays */
  items?: JsonSchemaSubset;
  /** string only; non-empty list of strings */
  enum?: string[];
  /** string only */
  maxLength?: number;
  /** integer / number only */
  maximum?: number;
}

const TYPES: ReadonlySet<string> = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean']);
const KEYWORDS: ReadonlySet<string> = new Set(['type', 'description', 'properties', 'required', 'items', 'enum', 'maxLength', 'maximum']);

/** Intersection of the provider rules: Anthropic and OpenAI allow [A-Za-z0-9_-]{1,64}; Gemini wants a leading letter or underscore. */
export const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** Nesting deeper than this is refused (Gemini limits schema depth; our tools never need more). */
export const MAX_SCHEMA_DEPTH = 5;
export const MAX_DESCRIPTION_LENGTH = 1024;
/** Upper bound of tools per task (Google's guidance 10–20, §3.4b). */
export const MAX_TOOLS_PER_TASK = 20;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function checkNode(node: unknown, path: string, depth: number, problems: string[]): void {
  if (!isPlainObject(node)) {
    problems.push(`${path}: must be an object`);
    return;
  }
  if (depth > MAX_SCHEMA_DEPTH) {
    problems.push(`${path}: nested deeper than ${MAX_SCHEMA_DEPTH}`);
    return;
  }
  for (const key of Object.keys(node)) {
    if (!KEYWORDS.has(key)) problems.push(`${path}: keyword "${key}" is not portable`);
  }
  const type = node.type;
  if (typeof type !== 'string' || !TYPES.has(type)) {
    problems.push(`${path}: type must be one of ${[...TYPES].join(', ')}`);
    return;
  }
  if ('description' in node && (typeof node.description !== 'string' || node.description.length > MAX_DESCRIPTION_LENGTH)) {
    problems.push(`${path}: description must be a string of at most ${MAX_DESCRIPTION_LENGTH} characters`);
  }
  const onlyFor = (key: string, allowed: string[]): void => {
    if (key in node && !allowed.includes(type)) problems.push(`${path}: "${key}" is only allowed on ${allowed.join(' / ')}`);
  };
  onlyFor('properties', ['object']);
  onlyFor('required', ['object']);
  onlyFor('items', ['array']);
  onlyFor('enum', ['string']);
  onlyFor('maxLength', ['string']);
  onlyFor('maximum', ['integer', 'number']);

  if (type === 'object') {
    const props = node.properties;
    if (!isPlainObject(props)) {
      problems.push(`${path}: an object needs "properties"`);
    } else {
      for (const [name, child] of Object.entries(props)) {
        if (!TOOL_NAME_PATTERN.test(name)) problems.push(`${path}.properties: property name "${name}" must match ${TOOL_NAME_PATTERN}`);
        checkNode(child, `${path}.properties.${name}`, depth + 1, problems);
      }
    }
    if ('required' in node) {
      const req = node.required;
      if (!Array.isArray(req) || !req.every((r) => typeof r === 'string')) {
        problems.push(`${path}: required must be a list of names`);
      } else {
        if (new Set(req).size !== req.length) problems.push(`${path}: required has duplicates`);
        for (const r of req) if (!isPlainObject(props) || !(r in props)) problems.push(`${path}: required name "${r}" is not a property`);
      }
    }
  }
  if (type === 'array') {
    if (!('items' in node)) problems.push(`${path}: an array needs "items"`);
    else checkNode(node.items, `${path}.items`, depth + 1, problems);
  }
  if ('enum' in node) {
    const e = node.enum;
    if (!Array.isArray(e) || e.length === 0 || !e.every((x) => typeof x === 'string')) {
      problems.push(`${path}: enum must be a non-empty list of strings`);
    } else if (new Set(e).size !== e.length) {
      problems.push(`${path}: enum has duplicates`);
    }
  }
  if ('maxLength' in node && !(Number.isInteger(node.maxLength) && (node.maxLength as number) >= 0)) {
    problems.push(`${path}: maxLength must be a non-negative integer`);
  }
  if ('maximum' in node && !(typeof node.maximum === 'number' && Number.isFinite(node.maximum))) {
    problems.push(`${path}: maximum must be a finite number`);
  }
}

/** Problems with a parameter schema; empty when it is inside the portable subset. Root must be an object. */
export function checkParameters(schema: unknown): string[] {
  const problems: string[] = [];
  if (isPlainObject(schema) && schema.type !== 'object') {
    problems.push('parameters: the root must be type "object"');
    return problems;
  }
  checkNode(schema, 'parameters', 1, problems);
  return problems;
}

/** Problems with one tool definition (name, description, parameters). */
export function checkToolSpec(spec: { name: unknown; description: unknown; parameters: unknown }): string[] {
  const problems: string[] = [];
  if (typeof spec.name !== 'string' || !TOOL_NAME_PATTERN.test(spec.name)) {
    problems.push(`name: must match ${TOOL_NAME_PATTERN}`);
  }
  if (typeof spec.description !== 'string' || spec.description.trim() === '' || spec.description.length > MAX_DESCRIPTION_LENGTH) {
    problems.push(`description: must be non-empty and at most ${MAX_DESCRIPTION_LENGTH} characters`);
  }
  problems.push(...checkParameters(spec.parameters));
  const label = typeof spec.name === 'string' ? spec.name : '?';
  return problems.map((p) => `tool ${label}: ${p}`);
}

/** Problems with a whole tool set: each tool, duplicate names, and the per-task limit. */
export function checkToolSet(specs: readonly { name: unknown; description: unknown; parameters: unknown }[]): string[] {
  const problems = specs.flatMap((s) => checkToolSpec(s));
  if (specs.length > MAX_TOOLS_PER_TASK) problems.push(`tool set: ${specs.length} tools, at most ${MAX_TOOLS_PER_TASK}`);
  const seen = new Set<string>();
  for (const s of specs) {
    if (typeof s.name !== 'string') continue;
    if (seen.has(s.name)) problems.push(`tool set: duplicate name "${s.name}"`);
    seen.add(s.name);
  }
  return problems;
}

/**
 * The schema the app validates arguments against: the same schema with
 * `additionalProperties: false` on every object, so a model that invents an
 * argument gets an error result instead of a tool run. Never sent to a provider.
 */
export function strictArgsSchema(schema: JsonSchemaSubset): Record<string, unknown> {
  const out: Record<string, unknown> = { ...schema };
  if (schema.type === 'object') {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema.properties ?? {})) props[k] = strictArgsSchema(v);
    out.properties = props;
    out.additionalProperties = false;
  }
  if (schema.type === 'array' && schema.items) out.items = strictArgsSchema(schema.items);
  return out;
}
