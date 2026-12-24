// Static Python code embedded with the other rules. Avoid materializing all
// fields when a caller observes only the count or one boundary field.
export const splitAnalyzer = String.raw`
def split_results(src, fn, refs, other):
    if (src.dynamic_builtins or fn.decorator_list or getattr(fn, 'type_params', ()) or
            any(src.bound[k] for k in ('*', 'type', 'str', 'bytes', 'len'))):
        return
    # Repeated reads must refer to one local value, never a descriptor,
    # expression with effects, global lookup or reassigned parameter.
    params = {a.arg for a in fn.args.posonlyargs + fn.args.args + fn.args.kwonlyargs}
    local = set()
    for name, uses in refs.items():
        writes = [x for x in uses if not isinstance(x.ctx, ast.Load)]
        if (name in params and other[name] == 1 and not writes or
                not other[name] and len(writes) == 1 and isinstance(writes[0].ctx, ast.Store)):
            local.add(name)

    found = {}
    todo = collections.deque(fn.body)
    while todo:
        n = todo.popleft()
        # Leave annotations and interpolated source text alone. Skipping
        # conditional expressions also prevents re-editing our fallback.
        if isinstance(n, (ast.IfExp, ast.JoinedStr)) or type(n).__name__ in ('TemplateStr', 'TypeAlias'):
            continue
        if isinstance(n, ast.AnnAssign):
            if n.value:
                todo.append(n.value)
            continue
        todo.extend(ast.iter_child_nodes(n))
        if (isinstance(n, ast.Call) and named(n.func, 'len') and
                len(n.args) == 1 and not n.keywords):
            call, edge = n.args[0], None
        elif isinstance(n, ast.Subscript) and isinstance(n.ctx, ast.Load):
            call, index = n.value, n.slice
            if type(index).__name__ == 'Index':
                index = index.value
            if isinstance(index, ast.Constant) and type(index.value) is int and index.value == 0:
                edge = 'first'
            elif (isinstance(index, ast.UnaryOp) and isinstance(index.op, ast.USub) and
                    isinstance(index.operand, ast.Constant) and type(index.operand.value) is int and
                    index.operand.value == 1):
                edge = 'last'
            else:
                continue
        else:
            continue
        if not (n.lineno == n.end_lineno and isinstance(call, ast.Call) and
                isinstance(call.func, ast.Attribute) and call.func.attr in ('split', 'rsplit') and
                isinstance(call.func.value, ast.Name) and call.func.value.id in local and
                not call.func.value.id.startswith('__') and len(call.args) == 1 and
                not call.keywords and constant(call.args[0]) and call.args[0].value):
            continue
        name, sep = src.segment(call.func.value), src.segment(call.args[0])
        value = call.args[0].value
        if edge is None:
            # Forward and reverse greedy matches maximize the number of
            # disjoint intervals of the same width, even for overlapping keys.
            fast = name + '.count(' + sep + ') + 1'
        else:
            first = edge == 'first'
            # Reversing the search can change the boundary when the separator
            # overlaps itself. A unique initial character rules out overlap.
            if first != (call.func.attr == 'split') and value.find(value[:1], 1) != -1:
                continue
            if first:
                fast = name + '[:' + name + '.find(' + sep + ')]'
            else:
                fast = name + '[' + name + '.rfind(' + sep + ') + ' + str(len(value)) + ':]'
            if first or len(value) != 1:
                fast = '(' + fast + ' if ' + sep + ' in ' + name + ' else ' + name + ')'
        guard = 'type(' + name + ') is ' + type(value).__name__
        expr = '(' + fast + ' if ' + guard + ' else ' + src.segment(n) + ')'
        key = ('python-split-edge' if edge else 'python-split-count', n.lineno)
        found[key] = None if key in found else src.replace(n, expr)
    for (kind, line), edit in sorted(found.items(), key=lambda entry: entry[0][1]):
        if edit:
            yield kind, line, [edit]
`;
