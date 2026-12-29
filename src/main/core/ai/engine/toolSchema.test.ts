import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020';
import {
  MAX_SCHEMA_DEPTH,
  MAX_TOOLS_PER_TASK,
  checkParameters,
  checkToolSet,
  checkToolSpec,
  strictArgsSchema,
  type JsonSchemaSubset,
} from './toolSchema';

const READ_FILE: JsonSchemaSubset = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'relative path', maxLength: 512 },
    mode: { type: 'string', enum: ['text', 'lines'] },
    maxLines: { type: 'integer', maximum: 2000 },
    tags: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
    exact: { type: 'boolean' },
    ratio: { type: 'number', maximum: 1.5 },
  },
  required: ['path'],
};

describe('checkParameters', () => {
  it('accepts a schema inside the subset', () => {
    expect(checkParameters(READ_FILE)).toEqual([]);
    expect(checkParameters({ type: 'object', properties: {} })).toEqual([]);
  });

  it('refuses keywords some providers reject', () => {
    for (const kw of ['$ref', 'anyOf', 'oneOf', 'allOf', 'additionalProperties', 'format', 'pattern', 'minimum', 'default', '$schema']) {
      const p = checkParameters({ type: 'object', properties: {}, [kw]: 'x' });
      expect(p.some((m) => m.includes(`"${kw}" is not portable`)), kw).toBe(true);
    }
  });

  it('requires an object root with properties', () => {
    expect(checkParameters({ type: 'string' })).toEqual(['parameters: the root must be type "object"']);
    expect(checkParameters({ type: 'object' })).toContain('parameters: an object needs "properties"');
    expect(checkParameters(null)).toEqual(['parameters: must be an object']);
    expect(checkParameters([])).toEqual(['parameters: must be an object']);
  });

  it('refuses type lists and unknown types', () => {
    expect(checkParameters({ type: 'object', properties: { a: { type: ['string', 'null'] } } })[0]).toMatch(/parameters\.properties\.a: type must be/);
    expect(checkParameters({ type: 'object', properties: { a: { type: 'null' } } })[0]).toMatch(/type must be/);
  });

  it('checks keyword placement by type', () => {
    const p = checkParameters({
      type: 'object',
      properties: {
        a: { type: 'integer', enum: ['1'] },
        b: { type: 'string', maximum: 3 },
        c: { type: 'number', maxLength: 3 },
        d: { type: 'string', items: { type: 'string' } },
        e: { type: 'array', properties: {}, items: { type: 'string' } },
      },
    });
    expect(p).toEqual(
      expect.arrayContaining([
        'parameters.properties.a: "enum" is only allowed on string',
        'parameters.properties.b: "maximum" is only allowed on integer / number',
        'parameters.properties.c: "maxLength" is only allowed on string',
        'parameters.properties.d: "items" is only allowed on array',
        'parameters.properties.e: "properties" is only allowed on object',
      ]),
    );
  });

  it('checks required, enum, items, maxLength and maximum values', () => {
    const p = checkParameters({
      type: 'object',
      properties: {
        arr: { type: 'array' },
        e1: { type: 'string', enum: [] },
        e2: { type: 'string', enum: ['a', 'a'] },
        m: { type: 'string', maxLength: 1.5 },
        x: { type: 'number', maximum: Infinity },
      },
      required: ['arr', 'missing', 'arr'],
    });
    expect(p).toEqual(
      expect.arrayContaining([
        'parameters.properties.arr: an array needs "items"',
        'parameters.properties.e1: enum must be a non-empty list of strings',
        'parameters.properties.e2: enum has duplicates',
        'parameters.properties.m: maxLength must be a non-negative integer',
        'parameters.properties.x: maximum must be a finite number',
        'parameters: required has duplicates',
        'parameters: required name "missing" is not a property',
      ]),
    );
    expect(checkParameters({ type: 'object', properties: {}, required: 'a' })).toContain('parameters: required must be a list of names');
  });

  it('refuses bad property names, long descriptions and deep nesting', () => {
    expect(checkParameters({ type: 'object', properties: { 'a b': { type: 'string' } } })[0]).toMatch(/property name "a b"/);
    expect(checkParameters({ type: 'object', properties: { a: { type: 'string', description: 'x'.repeat(1025) } } })[0]).toMatch(/description/);
    let deep: JsonSchemaSubset = { type: 'string' };
    for (let i = 0; i < MAX_SCHEMA_DEPTH; i++) deep = { type: 'object', properties: { n: deep } };
    expect(checkParameters(deep).some((m) => m.includes('nested deeper'))).toBe(true);
    let ok: JsonSchemaSubset = { type: 'string' };
    for (let i = 0; i < MAX_SCHEMA_DEPTH - 1; i++) ok = { type: 'object', properties: { n: ok } };
    expect(checkParameters(ok)).toEqual([]);
  });
});

describe('checkToolSpec / checkToolSet', () => {
  const tool = { name: 'read_file', description: 'Read a file from the workspace.', parameters: READ_FILE };

  it('accepts a valid tool and prefixes problems with the tool name', () => {
    expect(checkToolSpec(tool)).toEqual([]);
    expect(checkToolSpec({ ...tool, name: '1read' })[0]).toMatch(/^tool 1read: name: must match/);
    expect(checkToolSpec({ ...tool, name: 'x'.repeat(65) })[0]).toMatch(/name: must match/);
    expect(checkToolSpec({ ...tool, name: 'files.read' })[0]).toMatch(/name: must match/);
    expect(checkToolSpec({ ...tool, description: '  ' })[0]).toMatch(/description: must be non-empty/);
    expect(checkToolSpec({ ...tool, name: 42 })[0]).toMatch(/^tool \?: name/);
  });

  it('refuses duplicate names and too many tools', () => {
    expect(checkToolSet([tool, tool])).toEqual(['tool set: duplicate name "read_file"']);
    const many = Array.from({ length: MAX_TOOLS_PER_TASK + 1 }, (_, i) => ({ ...tool, name: `t${i}` }));
    expect(checkToolSet(many)).toEqual([`tool set: ${MAX_TOOLS_PER_TASK + 1} tools, at most ${MAX_TOOLS_PER_TASK}`]);
    expect(checkToolSet(many.slice(0, MAX_TOOLS_PER_TASK))).toEqual([]);
  });
});

describe('strictArgsSchema', () => {
  const ajv = new Ajv2020({ strict: true });
  const validate = ajv.compile(strictArgsSchema(READ_FILE));

  it('accepts valid arguments', () => {
    expect(validate({ path: 'a.txt', mode: 'lines', maxLines: 10, tags: [{ key: 'k' }], exact: true, ratio: 1 })).toBe(true);
  });

  it('refuses invented properties at every level and out-of-range values', () => {
    expect(validate({ path: 'a', extra: 1 })).toBe(false);
    expect(validate({ path: 'a', tags: [{ key: 'k', extra: 1 }] })).toBe(false);
    expect(validate({ path: 'a', maxLines: 2001 })).toBe(false);
    expect(validate({ path: 'a'.repeat(513) })).toBe(false);
    expect(validate({ path: 'a', mode: 'binary' })).toBe(false);
    expect(validate({})).toBe(false);
  });

  it('does not change the sent schema', () => {
    expect('additionalProperties' in READ_FILE).toBe(false);
    expect(checkParameters(READ_FILE)).toEqual([]);
  });
});
