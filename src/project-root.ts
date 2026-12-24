import { realpathSync } from 'node:fs';

// On Windows the JS implementation can preserve the caller's spelling.
// Use the volume's native path for CLI, MCP, history and lock identity.
export function projectRoot(path: string) {
  return realpathSync.native(path);
}
