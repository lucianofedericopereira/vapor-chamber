/**
 * The JSON Schema an action's tool takes: one generator for the three tool
 * outputs, `toAnthropicTools` / `toOpenAITools` (schema.ts) and
 * `busToMcpTools` (mcp.ts). Sharing one generator keeps the three consistent:
 * `'any'` is not a JSON Schema type, and a field the validator requires must be
 * listed `required` or a model is told it may omit it. See
 * tests/tools-any-field.test.ts.
 *
 * A typed field is required; an `'any'` field is `{}` (no constraint) and
 * optional. `target` and `payload` are required when the action declares them.
 */
import type { ActionSchema, FieldMap } from './schema.js';

/** A FieldMap as a JSON Schema object. */
export type ToolObjectSchema = { type: 'object'; properties: Record<string, { type?: string }>; required?: string[] };

/** An action's tool input: `target` and `payload`, each when declared. */
export type ToolInputSchema = {
  type: 'object';
  properties: { target?: ToolObjectSchema; payload?: ToolObjectSchema };
  required?: string[];
};

function objectSchema(fields: FieldMap): ToolObjectSchema {
  const entries: Array<[string, { type?: string }]> = [];
  const required: string[] = [];
  for (const [key, type] of Object.entries(fields)) {
    if (type === 'any') entries.push([key, {}]);
    else {
      entries.push([key, { type }]);
      required.push(key);
    }
  }
  // fromEntries defines own keys, so a declared `__proto__` field stays in the
  // schema instead of being swallowed by the inherited setter.
  const properties = Object.fromEntries(entries) as Record<string, { type?: string }>;
  const schema: ToolObjectSchema = { type: 'object', properties };
  if (required.length) schema.required = required;
  return schema;
}

/** @internal */
export function toolInputSchema(def: ActionSchema): ToolInputSchema {
  const schema: ToolInputSchema = { type: 'object', properties: {} };
  const required: string[] = [];
  if (def.target) {
    schema.properties.target = objectSchema(def.target);
    required.push('target');
  }
  if (def.payload) {
    schema.properties.payload = objectSchema(def.payload);
    required.push('payload');
  }
  if (required.length) schema.required = required;
  return schema;
}
