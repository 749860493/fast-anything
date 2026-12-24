"""Test-only oracle for the matrix chain rewrite: python -I -B matrix-check.py MODE

Reads {name: {original, edited}} from stdin and executes only those test sources.
"""
import ast
import json
import random
import sys

import numpy as np

EVENTS = []


def load(source, mark=False):
    """Compile work(), optionally recording which side of the generated `if` ran."""
    tree = ast.parse(source)
    branch = []
    if mark:
        guard, = [node for node in ast.walk(tree) if isinstance(node, ast.If)]
        for name, body in (('alternate', guard.body), ('original', guard.orelse)):
            body.insert(0, ast.parse('_branch.append(%r)' % name).body[0])
        ast.fix_missing_locations(tree)
    space = {'_branch': branch}
    exec(compile(tree, '<matrix>', 'exec'), space)
    return space['work'], branch


def describe(value):
    if not isinstance(value, np.ndarray):
        return type(value).__name__, repr(value)
    data = repr(value.tolist()) if value.dtype.kind == 'O' else value.tobytes()
    return (type(value).__name__, value.dtype.str, value.shape,
            value.flags.c_contiguous, value.flags.f_contiguous, data)


def outcome(work, operands):
    EVENTS.clear()
    try:
        result = 'value', describe(work(*operands))
    except Exception as error:
        result = 'raise', type(error).__name__, str(error)
    return result, list(EVENTS)


class Pair:
    def __init__(self, sources):
        self.original = load(sources['original'])[0]
        self.edited, self.branch = load(sources['edited'], True)
        self.taken = {'alternate': 0, 'original': 0}

    def check(self, make, branch, label):
        # make() runs once per side, so stateful operands can be rebuilt.
        expected = outcome(self.original, make())
        self.branch.clear()
        actual = outcome(self.edited, make())
        assert actual == expected, (label, actual, expected)
        assert self.branch == [branch], (label, self.branch, branch)
        self.taken[branch] += 1
        return expected[0]


def choose(shape, right):
    """Expected branch, from the multiplications and temporary size of each order."""
    m, k, n, p = shape
    left_first = (m*k*n + m*n*p, m*n)    # (a @ b) @ c
    right_first = (k*n*p + m*k*p, k*p)   # a @ (b @ c)
    current, other = (right_first, left_first) if right else (left_first, right_first)
    return 'alternate' if other[0] < current[0] and other[1] <= current[1] else 'original'


def reference(a, b, c):
    """Exact Python integer triple products, reduced into the dtype afterwards."""
    bits = a.dtype.itemsize * 8
    x, y, z = a.tolist(), b.tolist(), c.tolist()
    exact = [[sum(x[i][j] * y[j][t] * z[t][col] for j in range(len(y)) for t in range(len(z)))
              for col in range(c.shape[1])] for i in range(len(x))]
    wrapped = [[value % 2**bits for value in row] for row in exact]
    if a.dtype.kind == 'i':
        wrapped = [[v - 2**bits if v >= 2**(bits - 1) else v for v in row] for row in wrapped]
    return np.array(wrapped, dtype=a.dtype), wrapped != exact


def exact_check(pair, operands, right, label):
    a, b, c = operands
    want, overflowed = reference(a, b, c)
    branch = choose(a.shape + c.shape, right)
    got = pair.check(lambda: operands, branch, label)
    assert got == ('value', describe(want)), (label, got, describe(want))
    return overflowed


def chain_shapes(m, k, n, p):
    return (m, k), (k, n), (n, p)


def overflow(pairs):
    rng = random.Random(20261216)
    fixed = [(4, 1, 4, 1), (1, 4, 1, 4), (3, 3, 3, 3),
             (3, 1, 3, 10),  # Less work the other way, but a larger temporary.
             (4, 2, 1, 2),   # Less work with an equally large temporary.
             (5, 2, 6, 3), (2, 5, 3, 6)]
    for dtype in ('i1', 'i2', 'i4', 'i8', 'u1', 'u2', 'u4', 'u8'):
        info = np.iinfo(dtype)

        def value():
            return rng.choice((info.min, info.max, rng.randint(info.min, info.max),
                               rng.randint(info.min, info.max)))

        overflowed = 0
        shapes = fixed + [tuple(rng.randint(1, 6) for _ in range(4)) for _ in range(24)]
        for shape in shapes:
            operands = [np.array([[value() for _ in range(cols)] for _ in range(rows)], dtype=dtype)
                        for rows, cols in chain_shapes(*shape)]
            for side in ('left', 'right'):
                overflowed += exact_check(pairs[side], operands, side == 'right', (side, dtype, shape))
        assert overflowed, ('no overflow exercised', dtype)


def patterned(pairs):
    def fill(kind, shape, dtype):
        rows, cols = shape
        info = np.iinfo(dtype)
        if kind == 'zero':
            return np.zeros(shape, dtype)
        if kind == 'identity':
            return np.eye(rows, cols, dtype=dtype)
        if kind == 'permutation':
            return np.ascontiguousarray(np.roll(np.eye(rows, cols, dtype=dtype), 1, axis=1))
        if kind == 'singular':  # Every row is the same, so the rank is at most one.
            return np.tile(np.resize(np.array([info.max, info.min, 3], dtype), cols), (rows, 1))
        return np.full(shape, info.max, dtype)

    for dtype in ('i1', 'u1', 'i8', 'u8'):
        for kind in ('zero', 'identity', 'permutation', 'singular', 'maximum'):
            for shape in ((4, 1, 4, 1), (1, 4, 1, 4), (5, 2, 6, 3), (2, 5, 3, 6)):
                operands = [fill(kind, s, dtype) for s in chain_shapes(*shape)]
                for side in ('left', 'right'):
                    exact_check(pairs[side], operands, side == 'right', (side, dtype, kind, shape))

    # Permutations that do not commute: only regrouping is allowed, never reordering.
    first = np.ascontiguousarray(np.eye(4, dtype='i4')[[1, 0, 2, 3]])
    second = np.ascontiguousarray(np.eye(4, dtype='i4')[[0, 2, 1, 3]])
    column = np.arange(1, 5, dtype='i4').reshape(4, 1)
    row = np.arange(1, 5, dtype='i4').reshape(1, 4)
    assert not np.array_equal(first @ second @ column, second @ first @ column)
    assert choose((4, 4, 4, 1), False) == choose((1, 4, 4, 4), True) == 'alternate'
    exact_check(pairs['left'], [first, second, column], False, 'noncommuting left')
    exact_check(pairs['right'], [row, first, second], True, 'noncommuting right')

    tall = np.array([[127], [-128], [5], [5]], 'i1')
    wide = np.array([[3, 3, -128, 127]], 'i1')
    square = fill('singular', (3, 3), 'i1')
    exact_check(pairs['left'], [square] * 3, False, 'one object three times')
    exact_check(pairs['left'], [tall, wide, tall], False, 'shared outer operand')
    # a @ b @ a: the third argument is ignored by the source itself.
    for a, b in ((tall, wide), (wide, tall)):
        want = reference(a, b, a)[0]
        got = pairs['repeated'].check(lambda: [a, b, None], choose(a.shape * 2, False), 'repeated')
        assert got == ('value', describe(want)), (got, describe(want))


class Quiet(np.ndarray):
    pass


class Loud(np.ndarray):
    def __matmul__(self, other):
        EVENTS.append(('matmul', self.shape, np.shape(other)))
        return (np.asarray(self) @ np.asarray(other)).view(Loud)

    def __rmatmul__(self, other):
        EVENTS.append(('rmatmul', np.shape(other), self.shape))
        return (np.asarray(other) @ np.asarray(self)).view(Loud)


class Term:
    """An element whose result spells out the order of every operation."""

    def __init__(self, text):
        self.text = text

    def __repr__(self):
        return self.text

    def join(self, symbol, left, right):
        EVENTS.append((symbol, repr(left), repr(right)))
        return Term('(%r%s%r)' % (left, symbol, right))

    def __mul__(self, other):
        return self.join('*', self, other)

    def __add__(self, other):
        return self.join('+', self, other)

    def __radd__(self, other):
        return self.join('+', other, self)


class Op:
    def __init__(self, name):
        self.name = name

    def __repr__(self):
        return self.name

    def __matmul__(self, other):
        EVENTS.append((self.name, repr(other)))
        return Op('(%s @ %r)' % (self.name, other))


def ints(shape, dtype='i4'):
    out = np.empty(shape, dtype)
    out[...] = (np.arange(out.size) * 37 - 11).reshape(out.shape)
    return out


def terms(prefix, shape):
    out = np.empty(shape, object)
    for index in np.ndindex(shape):
        out[index] = Term(prefix + ''.join(map(str, index)))
    return out


def retained(pairs):
    swapped = np.dtype('i4').newbyteorder()
    tagged = np.dtype('i4', metadata={'unit': 'test'})
    assert not ints((2, 2), swapped).dtype.isnative and ints((2, 2), tagged).dtype.metadata
    for side, shapes in (('left', [(4, 2), (2, 4), (4, 2)]), ('right', [(2, 4), (4, 2), (2, 4)])):
        pair = pairs[side]
        (m, k), _, (n, p) = shapes

        def base(dtype='i4'):
            return [ints(shape, dtype) for shape in shapes]

        def one(index, change):
            operands = base()
            operands[index] = change(operands[index])
            return operands

        def mixed(index, common, odd):
            operands = base(common)
            operands[index] = operands[index].astype(odd)
            return operands

        # Control: with plain integers these same shapes do take the rewrite.
        for dtype in ('i1', 'i4', 'u8'):
            pair.check(lambda: base(dtype), 'alternate', (side, 'control', dtype))

        cases = []
        for dtype in ('f4', 'f8', 'c16', '?', 'O', swapped, tagged):
            cases.append(('dtype %s' % dtype, lambda d=dtype: base(d)))
        changes = (
            ('fortran', np.asfortranarray),
            ('strided', lambda x: np.repeat(x, 2, axis=1)[:, ::2]),
            ('subclass', lambda x: x.view(Quiet)),
            ('override', lambda x: x.view(Loud)),
            ('scalar', lambda x: np.array(3, 'i4')),
            ('stacked', lambda x: np.stack([x, x])),
        )
        for index in range(3):
            for common, odd in (('i1', 'i2'), ('i4', 'u4'), ('i8', 'u8'), ('i4', 'f8')):
                cases.append(('mixed %s %s %d' % (common, odd, index),
                              lambda i=index, c=common, o=odd: mixed(i, c, o)))
            for name, change in changes:
                cases.append(('%s %d' % (name, index), lambda i=index, f=change: one(i, f)))
            cases.append(('vector %d' % index,
                          lambda i=index: one(i, lambda x: (x[0] if i == 0 else x[:, 0]).copy())))
        for axis in range(4):
            dims = [m, k, n, p]
            dims[axis] = 0
            cases.append(('empty %d' % axis, lambda d=chain_shapes(*dims): [ints(s) for s in d]))
        cases.append(('traced objects', lambda: [terms(x, s) for x, s in zip('abc', shapes)]))
        cases.append(('custom operators', lambda: [Op(x) for x in 'abc']))
        cases.append(('none', lambda: one(0, lambda x: None)))
        cases.append(('list', lambda: one(1, lambda x: x.tolist())))
        assert not np.asfortranarray(base()[0]).flags.c_contiguous
        for label, make in cases:
            pair.check(make, 'original', (side, label))

        # The cost test alone would accept these; the shape test must not.
        for shape in ((k + 1, n), (k, n + 1)):
            result = pair.check(lambda: one(1, lambda _: ints(shape)), 'original', (side, shape))
            assert result[0] == 'raise', (side, shape, result)

    # Regrouping floats is observable: one order underflows to zero, the other does not.
    for side, shapes in (('left', [(4, 1), (1, 4), (4, 1)]), ('right', [(1, 4), (4, 1), (1, 4)])):
        def make():
            return [np.full(s, v) for s, v in zip(shapes, (1e-200, 1e-200, 1e200))]

        a, b, c = make()
        zero, tiny = (a @ b) @ c, a @ (b @ c)
        assert not zero.any() and np.all((tiny > 0) & (tiny < 1e-199)), (zero, tiny)
        assert choose(a.shape + c.shape, side == 'right') == 'alternate'
        result = pairs[side].check(make, 'original', (side, 'underflow'))
        assert result == ('value', describe(zero if side == 'left' else tiny)), result


if __name__ == '__main__':
    loaded = {name: Pair(sources) for name, sources in json.load(sys.stdin).items()}
    {'overflow': overflow, 'patterned': patterned, 'retained': retained}[sys.argv[1]](loaded)
    print(json.dumps({name: pair.taken for name, pair in loaded.items()}))
