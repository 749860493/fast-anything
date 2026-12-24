// Parsed by the same isolated standard-library analyzer as the other Python
// rules. Never import NumPy in Fast Anything or inspect an array's contents.
export const matrixAnalyzer = String.raw`
def numpy_import(tree, bound):
    imports = [alias.asname or 'numpy' for stmt in tree.body if isinstance(stmt, ast.Import)
               for alias in stmt.names if alias.name == 'numpy']
    if len(imports) != 1 or bound[imports[0]] != 1 or bound['type'] or bound['*']:
        return
    name = imports[0]
    if name.startswith('__') or not name.isascii():
        return
    direct = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and named(node.value, name):
            direct.add(node.value)
            if not isinstance(node.ctx, ast.Load) or node.attr == '__dict__':
                return
        if any(getattr(param, 'name', None) in ('type', name) for param in getattr(node, 'type_params', ())):
            return
    if any(named(node, name) and node not in direct for node in ast.walk(tree)):
        return
    line = next(stmt.lineno for stmt in tree.body if isinstance(stmt, ast.Import)
                and any(alias.name == 'numpy' for alias in stmt.names))
    return name, line


def matmul(node):
    return isinstance(node, ast.BinOp) and isinstance(node.op, ast.MatMult)


def matrix_chain(src, fn, nodes, other):
    alias, imported = src.numpy
    if src.dynamic_builtins or fn.decorator_list or fn.lineno <= imported:
        return
    available = {arg.arg for arg in fn.args.posonlyargs + fn.args.args + fn.args.kwonlyargs}
    unavailable = set(bindings(n for n in nodes if not isinstance(n, (ast.Name, ast.arg))))
    unavailable.update(n.id for n in nodes if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Del))
    for stmt in fn.body:
        assign = isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name)
        if not (assign or isinstance(stmt, ast.Return)):
            continue
        expr = stmt.value
        if not matmul(expr) or matmul(expr.left) == matmul(expr.right):
            if assign and stmt.targets[0].id not in other:
                available.add(stmt.targets[0].id)
            continue
        left = matmul(expr.left)
        args = ((expr.left.left, expr.left.right, expr.right) if left
                else (expr.left, expr.right.left, expr.right.right))
        if (stmt.lineno != stmt.end_lineno or any(
                not isinstance(x, ast.Name) or x.id not in available or x.id in unavailable or
                x.id.startswith('__') or not x.id.isascii() or x.id != src.segment(x) for x in args)):
            continue
        if src.lines[stmt.lineno-1][stmt.end_col_offset:].strip():
            continue
        a, b, c = names = [x.id for x in args]
        # Fixed-width integers with identical dtypes use the same modular ring.
        # Floats and mixed types can give different answers when regrouped.
        # No reordering of calls, global lookups, views with custom operators,
        # broadcasting or inputs which would have raised shape errors.
        m, k, n, p = a+'.shape[0]', a+'.shape[1]', c+'.shape[0]', c+'.shape[1]'
        left_items, right_items = m+' * '+n, k+' * '+p
        left_cost = left_items+' * ('+k+' + '+p+')'
        right_cost = right_items+' * ('+m+' + '+n+')'
        fewer = (right_cost+' < '+left_cost if left else left_cost+' < '+right_cost)
        smaller = (right_items+' <= '+left_items if left else left_items+' <= '+right_items)
        guards = [
            ' and '.join('type('+x+') is '+alias+'.ndarray' for x in names),
            ' == '.join(x+'.ndim' for x in names)+' == 2',
            ' and '.join(x+".dtype.kind in ('i', 'u')" for x in names),
            ' == '.join(x+'.dtype' for x in names)+' and '+a+'.dtype.isnative',
            ' and '.join(x+'.dtype.metadata is None' for x in names),
            ' and '.join(x+'.flags.c_contiguous' for x in names),
            k+' == '+b+'.shape[0] and '+b+'.shape[1] == '+n,
            ' and '.join(d+' > 0' for d in (m,k,n,p)),
            smaller, fewer,
        ]
        alt = (a+' @ ('+b+' @ '+c+')' if left else '('+a+' @ '+b+') @ '+c)
        step = src.step(fn, stmt)
        line = src.segment(stmt)
        replacement = src.data[src.start(stmt):src.start(expr)].decode('utf-8') + alt
        replacement += src.data[src.end(expr):src.end(stmt)].decode('utf-8')
        prefix = ['# Keep the original order unless integer products need less work.',
                  'if (', step+guards[0]] + [step+'and '+g for g in guards[1:]]
        prefix += ['):', step+replacement, 'else:']
        yield 'python-matrix-chain', expr.lineno, [src.before(stmt, prefix), src.replace(stmt, step+line)]
`;
