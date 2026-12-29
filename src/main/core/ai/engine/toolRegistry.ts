// The tools offered to the model for one task (design §3.5).
//
// Definitions are checked against the portable schema subset when the
// registry is built. Every call is checked before anything runs: known tool,
// arguments that parsed as JSON, and arguments valid against the strict
// schema (no invented fields). Path problems and tool failures come back to
// the model as error results; they never stop the job by themselves.

import Ajv2020 from 'ajv/dist/2020';
import type { ValidateFunction } from 'ajv';
import { ToolPathError, type FileTool, type FileToolContext, type ToolOutcome } from './fileTools';
import { checkToolSet, strictArgsSchema } from './toolSchema';
import type { ToolCall, ToolSpec } from './types';

export class ToolRegistryError extends Error {}

const MAX_ERROR_TEXT = 300;

export class ToolRegistry {
  private readonly tools = new Map<string, { tool: FileTool; validate: ValidateFunction }>();
  private readonly ajv = new Ajv2020({ strict: true, allErrors: false });

  constructor(tools: readonly FileTool[]) {
    const problems = checkToolSet(tools.map((t) => t.spec));
    if (problems.length > 0) throw new ToolRegistryError(`Tool definitions are not portable: ${problems.join('; ')}`);
    for (const tool of tools) this.tools.set(tool.spec.name, { tool, validate: this.ajv.compile(strictArgsSchema(tool.spec.parameters)) });
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()].map((t) => t.tool.spec);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** Runs one call. Never throws for model mistakes; only an abort propagates. */
  async run(call: ToolCall, ctx: FileToolContext): Promise<ToolOutcome> {
    if (ctx.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const entry = this.tools.get(call.name);
    if (!entry) return { text: `There is no tool named "${call.name.slice(0, 64)}". Available: ${[...this.tools.keys()].join(', ')}.`, isError: true, invalid: true };
    if (call.argsError !== undefined) return { text: `The call was not run: ${call.argsError}. Send the arguments as one JSON object.`, isError: true, invalid: true };
    const args = call.args ?? {};
    if (!entry.validate(args)) {
      const why = this.ajv.errorsText(entry.validate.errors, { dataVar: 'arguments' }).slice(0, MAX_ERROR_TEXT);
      return { text: `The call was not run: ${why}.`, isError: true, invalid: true };
    }
    try {
      return await entry.tool.run(args as Record<string, unknown>, ctx);
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') throw e;
      if (ctx.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      if (e instanceof ToolPathError) return { text: e.message, isError: true };
      // File-system errors carry absolute paths; the model gets only the code.
      const code = (e as { code?: unknown }).code;
      return { text: `${call.name} failed${typeof code === 'string' ? ` (${code})` : ''}.`, isError: true };
    }
  }
}
