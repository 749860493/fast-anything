import { parse } from '@babel/parser';
import traverse, { type NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import type { Rewrite } from '../model.js';

type Candidate = { rule: Rewrite; offset: number; insert: string };

function literal(node?: t.Node | null) {
  if (t.isStringLiteral(node)) return node.value;
}

// Read only literal strings or a literal array of SQL lines. Never import the application,
// evaluate an expression or open a database when looking for a candidate.
function sqlText(node: t.Node) {
  const value = literal(node);
  if (value != null) return value;
  if (!t.isCallExpression(node) || node.arguments.length !== 1) return;
  const member = node.callee;
  if (
    !t.isMemberExpression(member) ||
    member.computed ||
    !t.isIdentifier(member.property, { name: 'join' }) ||
    !t.isArrayExpression(member.object)
  )
    return;
  const separator = literal(node.arguments[0]);
  if (separator == null || !['', ' ', '\n'].includes(separator)) return;
  const lines = member.object.elements.map(literal);
  if (lines.every((line) => line != null)) return lines.join(separator);
}

function statements(node: t.Node) {
  const sql = sqlText(node);
  if (!sql || sql.length > 8192) return;
  // Hide string contents before splitting statements. Quoted identifiers, comments,
  // schema qualifiers and extension loading fall outside the supported grammar.
  if (/--|\/\*|\*\/|[\0#]/.test(sql)) return;
  // A non-identifier marker ensures a SQL string cannot become the target table or key.
  const text = sql.replace(/'[^';]*'/g, ' # ').toLowerCase();
  if (
    /['"\x60\[\].]|\b(?:attach|detach|load_extension|alter|drop|trigger|index|unique|update|delete|vacuum)\b/.test(
      text,
    )
  )
    return;
  return text
    .replace(/\s+/g, ' ')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

function schema(batch: string[]) {
  const commands = batch.filter((sql) => !/^pragma temp_store *= *memory$/.test(sql));
  const create = /^create table ([a-z_]\w{0,62}) *\(([^()]+)\)(?: strict)?$/.exec(commands[0] ?? '');
  if (!create || commands.length < 2) return;
  const table = create[1]!;
  const fields = new Set<string>(),
    seen = new Set<string>();
  for (const part of create[2]!.split(',')) {
    const field = /^([a-z_]\w{0,62}) (?:integer|int|text|real|numeric|blob)( primary key| not null)?$/.exec(
      part.trim(),
    );
    if (!field || seen.has(field[1]!)) return;
    // TEXT and INT primary keys have an implicit ordered index. Replacing
    // its traversal with rowid order can change rows returned by get/limit.
    if (field[2] === ' primary key' && !part.trim().endsWith(' integer primary key')) return;
    seen.add(field[1]!);
    if (field[2] !== ' primary key') fields.add(field[1]!);
  }
  for (const seed of commands.slice(1)) {
    if (!/^(?:insert into |with recursive )/.test(seed) || /\b(?:create|pragma|replace)\b/.test(seed))
      return;
    if (/\binsert into (\w+)\b/.exec(seed)?.[1] !== table) return;
  }
  return { table, fields };
}

function lookup(sql: string) {
  const query = /^select ([\w (),*]+) from (\w+) where (\w+) *= *\?(.*)$/.exec(sql);
  if (!query || /\b(from|select|where|with|distinct)\b/.test(query[1]!)) return;
  const projection = query[1]!
    .replace(/\bcoalesce\(sum\(\w+\), *0\)/g, 'aggregate')
    .replace(/\b(?:count|sum|min|max|avg)\((?:\*|\w+)\)/g, 'aggregate');
  for (const element of projection.split(',')) {
    const field = /^(?:\*|\w+)(?: as (\w+))?$/.exec(element.trim());
    if (!field || field[1] === query[3]) return;
  }
  let tail = query[4]!.replace(/ limit (?:\?|\d+)$/, '');
  const order = tail.indexOf(' order by ');
  if (order >= 0) {
    const keys = tail.slice(order + 10).split(',');
    if (!keys.every((k) => /^\w+(?: asc| desc)?$/.test(k.trim()))) return;
    tail = tail.slice(0, order);
  }
  if (
    tail &&
    (!tail.startsWith(' and ') ||
      !tail
        .slice(5)
        .split(' and ')
        .every((s) => /^\w+ *(?:= *(?:#|\d+)|[<>]=? *(?:\?|\d+))$/.test(s)))
  )
    return;
  return { table: query[2]!, field: query[3]! };
}

function method(ref: NodePath) {
  const member = ref.parentPath;
  if (
    !member?.isMemberExpression() ||
    member.node.object !== ref.node ||
    member.node.computed ||
    !t.isIdentifier(member.node.property)
  )
    return;
  const call = member.parentPath;
  if (!call.isCallExpression() || call.node.callee !== member.node) return;
  return { call, name: member.node.property.name };
}

function repeated(call: NodePath) {
  const parent = call.findParent((p) => p.isLoop() || p.isFunction());
  if (!parent || parent.isLoop()) return !!parent;
  const callback = parent.parentPath;
  if (!callback?.isCallExpression() || callback.node.arguments[0] !== parent.node) return false;
  const member = callback.node.callee;
  return (
    t.isMemberExpression(member) &&
    !member.computed &&
    t.isIdentifier(member.property) &&
    ['map', 'forEach', 'flatMap', 'reduce'].includes(member.property.name)
  );
}

function inspect(db: NodePath<t.VariableDeclarator>, source: string): Candidate | undefined {
  const ctor = db.node.init;
  const id = db.node.id;
  const declaration = db.parentPath;
  if (
    !t.isIdentifier(id) ||
    !t.isNewExpression(ctor) ||
    !t.isIdentifier(ctor.callee) ||
    ctor.arguments.length !== 1 ||
    !t.isStringLiteral(ctor.arguments[0], { value: ':memory:' }) ||
    !declaration.isVariableDeclaration({ kind: 'const' }) ||
    declaration.node.declarations.length !== 1
  )
    return;
  const block = declaration.parentPath;
  if (!block.isBlockStatement() && !block.isProgram()) return;
  const imported = db.scope.getBinding(ctor.callee.name);
  if (
    !imported ||
    imported.kind !== 'module' ||
    imported.constantViolations.length ||
    imported.referencePaths.length !== 1 ||
    imported.referencePaths[0]?.node !== ctor.callee ||
    !imported.path.isImportSpecifier() ||
    imported.path.node.importKind === 'type' ||
    !t.isIdentifier(imported.path.node.imported, { name: 'DatabaseSync' }) ||
    !imported.path.parentPath.isImportDeclaration() ||
    imported.path.parentPath.node.importKind === 'type' ||
    imported.path.parentPath.node.source.value !== 'node:sqlite'
  )
    return;

  const binding = db.scope.getBinding(id.name);
  if (!binding?.constant || binding.path.node !== db.node) return;
  const setup: string[] = [];
  let column: string | undefined,
    table: string | undefined,
    offset: number | undefined,
    line = 0,
    reads = 0;
  let loop = false;

  // Every use must belong to this exact lexical binding. Decline escaping handles and any
  // dynamic SQL, late schema changes, multiple tables or competing lookup keys.
  for (const ref of binding.referencePaths.toSorted((a, b) => a.node.start! - b.node.start!)) {
    const use = method(ref);
    if (!use || ref.node.start! < db.node.end!) return;
    const { call, name } = use;
    if (column && name === 'close' && !call.node.arguments.length) continue;
    if (call.node.arguments.length !== 1) return;
    const sql = statements(call.node.arguments[0]!);
    if (!sql?.length) return;
    const statement = call.parentPath;
    if (name === 'exec') {
      if (column || !statement.isExpressionStatement() || statement.parentPath !== block) return;
      setup.push(...sql);
      continue;
    }
    if (
      name !== 'prepare' ||
      sql.length !== 1 ||
      !statement.isVariableDeclarator() ||
      !t.isIdentifier(statement.node.id) ||
      !statement.parentPath.isVariableDeclaration({ kind: 'const' }) ||
      statement.parentPath.node.declarations.length !== 1 ||
      statement.parentPath.parentPath !== block
    )
      return;
    const read = lookup(sql[0]!);
    if (!read || (column && (column !== read.field || table !== read.table))) return;
    column = read.field;
    table = read.table;
    offset ??= statement.parentPath.node.start!;
    line ||= call.node.loc!.start.line;
    const prepared = statement.scope.getBinding(statement.node.id.name);
    if (!prepared?.constant || prepared.path.node !== statement.node || !prepared.referenced) return;
    const parameters = sql[0]!.split('?').length - 1;
    for (const site of prepared.referencePaths) {
      const run = method(site);
      if (
        !run ||
        !['all', 'get'].includes(run.name) ||
        run.call.node.arguments.length !== parameters ||
        run.call.node.arguments.some((arg) => t.isSpreadElement(arg))
      )
        return;
      reads++;
      loop ||= repeated(run.call);
    }
  }

  const model = schema(setup);
  if (
    offset === undefined ||
    !model ||
    model.table !== table ||
    !column ||
    !model.fields.has(column) ||
    (!loop && reads < 2)
  )
    return;
  const before = source.slice(source.lastIndexOf('\n', offset - 1) + 1, offset);
  const gap = /^\s*$/.test(before) ? (source.includes('\r\n') ? '\r\n' : '\n') + before : ' ';
  const index = 'fa_idx_' + table + '_' + column;
  const sql = 'CREATE INDEX ' + index + ' ON ' + table + '(' + column + ')';
  return {
    offset,
    insert: id.name + ".exec('" + sql + "');" + gap,
    rule: {
      id: 'sqlite-index',
      strategy: 'sqlite-index',
      line,
      title: 'Index repeated in-memory SQLite lookups',
      reason:
        'Repeated parameterized reads use one unindexed key. Test a single-column index after seeding and include its startup and memory costs in verification.',
    },
  };
}

function candidate(source: string) {
  if (source.length > 512_000 || !source.includes('node:sqlite') || !source.includes(':memory:')) return;
  try {
    const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
    const matches: Candidate[] = [];
    let dynamic = false;
    traverse(ast, {
      CallExpression(path) {
        if (t.isIdentifier(path.node.callee, { name: 'eval' })) dynamic = true;
      },
      VariableDeclarator(path) {
        const match = inspect(path, source);
        if (match) matches.push(match);
      },
    });
    if (!dynamic && matches.length === 1) return matches[0];
  } catch {
    // Unsupported source, never a reason to block a manual trial.
  }
}

export function serviceRewrites(source: string): Rewrite[] {
  const edit = candidate(source);
  return edit ? [edit.rule] : [];
}

export function rewriteService(source: string, rule: Rewrite): string | undefined {
  const edit = candidate(source);
  if (
    !edit ||
    rule.id !== edit.rule.id ||
    rule.strategy !== edit.rule.strategy ||
    rule.line !== edit.rule.line
  )
    return;
  return source.slice(0, edit.offset) + edit.insert + source.slice(edit.offset);
}
