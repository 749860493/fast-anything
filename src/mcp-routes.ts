import type { Command, View } from './model.js';

// Keep tool discovery, dispatch and follow-up suggestions on the same routes.
export const mcpAliases: ReadonlyMap<Command, Command> = new Map<Command, Command>([
  ['doctor', 'inspect'],
  ['languages', 'inspect'],
  ['context', 'status'],
  ['history', 'status'],
  ['diff', 'status'],
  ['service', 'resources'],
  ['leaks', 'resources'],
  ['investigate', 'guard'],
  ['go', 'optimize'],
  ['studio', 'report'],
]);

export function mapMcpActions(view: View, legacy = false): View {
  if (legacy || !view.actions?.length) return view;
  const actions = view.actions.map((item) => {
    const owner = mcpAliases.get(item.command);
    if (!owner || item.tool !== 'fast_' + item.command) return item;
    return { ...item, tool: 'fast_' + owner, args: { ...item.args, action: item.command } };
  });
  return { ...view, actions };
}
