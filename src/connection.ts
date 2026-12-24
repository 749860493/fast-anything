import { statSync } from 'node:fs';
import { projectRoot } from './project-root.js';
import { fileURLToPath } from 'node:url';
import { stringify } from 'smol-toml';

// Resolve this exact distribution so PATH cannot silently select an older CLI.
export function connection(root: string, format: string) {
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory())
    throw new Error('Choose an existing project directory with --cwd.');
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const server = { command: process.execPath, args: [cli, 'mcp', '--cwd', projectRoot(root)] };
  if (format === 'json') return JSON.stringify({ mcpServers: { 'fast-anything': server } }, null, 2);
  if (format === 'toml') return stringify({ mcp_servers: { 'fast-anything': server } }).trimEnd();
  throw new Error('Choose --config json or --config toml.');
}
