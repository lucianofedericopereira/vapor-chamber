#!/usr/bin/env node
// vc-mcp: vc-test as MCP tools, on stdio (scripts/vc-test/mcp.mjs).
//
//   vc-mcp [--root <dir>] [--config <file>]
//
// Started by an MCP client in the project root. The root and the config are
// fixed here, by whoever configures the client; an agent only picks test files.
import { parseArgs } from 'node:util';
import { serveVcMcp } from '../scripts/vc-test/mcp.mjs';

const { values } = parseArgs({ options: { root: { type: 'string' }, config: { type: 'string' } } });
const dispose = serveVcMcp({ root: values.root, config: values.config });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void dispose().then(() => process.exit(0));
  });
}
process.stdin.on('end', () => {
  void dispose().then(() => process.exit(0));
});
