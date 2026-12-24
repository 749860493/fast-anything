// Parsed by the same isolated standard-library analyzer as the other Python
// rules. Turns list.count inside a loop over the same list into one pass.
export const histogramAnalyzer = String.raw`
def histogram(src, fn, used):
    # Only exact builtin scalars take the dictionary path: their equality agrees
    # with hashing (True == 1 included) and runs no user code. Floats, subclasses
    # and custom types keep list.count. Bytes are never mixed with str or int,
    # so python -b still warns or raises exactly as the original does.
    if (src.dynamic_builtins or fn.decorator_list or getattr(fn, 'type_params', ()) or
            used.intersection({'_fa_linear', '_fa_value'}) or
            any(name in src.bound for name in (
                '*', 'type', 'list', 'tuple', 'int', 'str', 'bytes', 'bool', 'all'))):
        return
    body = fn.body[1:] if ast.get_docstring(fn) is not None else fn.body
    if len(body) != 3:
        return
    first, loop, last = body
    if isinstance(first, ast.Assign) and len(first.targets) == 1:
        made = first.targets[0]
    elif isinstance(first, ast.AnnAssign):
        made = first.target
    else:
        return
    if not (isinstance(made, ast.Name) and isinstance(first.value, ast.Dict) and not first.value.keys and
            isinstance(loop, ast.For) and isinstance(loop.target, ast.Name) and
            isinstance(loop.iter, ast.Name) and len(loop.body) == 1 and not loop.orelse and
            isinstance(last, ast.Return) and named(last.value, made.id)):
        return
    result, item, values = made.id, loop.target.id, loop.iter.id
    params = {a.arg for a in ast.walk(fn.args) if isinstance(a, ast.arg)}
    if (values not in params or result in params or item in params or
            len({result, item, values}) != 3 or
            any(name.startswith('__') for name in (result, item, values))):
        return
    stmt = loop.body[0]
    if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and
            isinstance(stmt.targets[0], ast.Subscript) and named(stmt.targets[0].value, result)):
        return
    key = stmt.targets[0].slice
    if type(key).__name__ == 'Index':  # Python 3.8
        key = key.value
    call = stmt.value
    if not (named(key, item) and isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and
            call.func.attr == 'count' and named(call.func.value, values) and len(call.args) == 1 and
            named(call.args[0], item) and not call.keywords and call.lineno == call.end_lineno):
        return
    step = src.step(fn, loop)
    kind = 'type(_fa_value) is '
    guard = [
        '_fa_linear = (type(' + values + ') is list or type(' + values + ') is tuple) and (',
        step + 'all(' + kind + 'str or ' + kind + 'int or ' + kind + 'bool',
        step + step + 'for _fa_value in ' + values + ') or',
        step + 'all(' + kind + 'bytes for _fa_value in ' + values + '))',
    ]
    counted = result + '.get(' + item + ', 0) + 1 if _fa_linear else ' + src.segment(call)
    yield 'python-histogram', call.lineno, [src.before(loop, guard), src.replace(call, counted)]
`;
