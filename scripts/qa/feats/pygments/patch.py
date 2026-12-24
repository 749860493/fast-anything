"""Install the experiment only in a freshly prepared Pygments 2.21.0 native trial."""

import hashlib
from pathlib import Path
import sys


def patched(raw):
    source = raw.replace(b'\r\n', b'\n')
    oid = hashlib.sha1(b'blob %d\0' % len(source) + source).hexdigest()
    if oid != 'ba60ad4ae3c1e805daacaca401a9adbe96e31f42':
        raise ValueError('Expected the original Pygments 2.21.0 lexer module')
    code = source.decode('utf-8')
    anchor = 'class RegexLexer(Lexer, metaclass=RegexLexerMeta):'
    start = code.index(anchor)
    selected = code.index('        tokendefs = self._tokens\n', start)
    found = code.index('                if m:\n', selected) + len('                if m:\n')
    output = (code[:start] + HELPER + code[start:selected] +
              DISPATCH + code[code.index('\n', selected):found] + MATCH + code[found:])
    compile(output, 'pygments/lexer.py', 'exec')
    if b'\r\n' in raw:
        output = output.replace('\n', '\r\n')
    return output.encode('utf-8')


def patch(workspace):
    root = Path(workspace).resolve(strict=True)
    if root.name != 'edit' or not root.parent.name.startswith('a'):
        raise ValueError('Expected a prepared V4 edit directory')
    path = root / 'pygments/lexer.py'
    if path.resolve(strict=True) != path or path.stat().st_nlink != 1:
        raise ValueError('Expected a private regular source file')
    path.write_bytes(patched(path.read_bytes()))


HELPER = r'''def _ordered_matches(rules):
    """Combine ordinary matchers without changing which matching rule wins."""
    if type(rules) is not list or not 6 <= len(rules) <= 64:
        return rules
    branches = []
    actions = {}
    groups = size = 0
    flags = None
    for rule in rules:
        match = rule[0]
        pattern = getattr(match, '__self__', None)
        if type(pattern) is not re.Pattern or match != pattern.match:
            return rules
        expr = pattern.pattern
        if type(expr) is not str or size + len(expr) > 32768:
            return rules
        # Wrapping a branch renumbers captures. Disallow backreferences,
        # conditionals, inline flags, named groups and verbose comments.
        if (pattern.flags & (re.X | re.DEBUG) or
                re.search(r'\\[1-9gk]|\(\?[^:=!>]', expr)):
            return rules
        if expr:
            if flags is None:
                flags = pattern.flags
            elif flags != pattern.flags:
                return rules
        size += len(expr)
        actions[groups + 1] = rule
        groups += pattern.groups + 1
        if groups > 128:
            return rules
        branches.append('(' + expr + ')')
    try:
        combined = re.compile('|'.join(branches), flags or 0)
    except (re.error, OverflowError, RecursionError, ValueError):
        return rules
    if combined.groups != groups:
        return rules
    # lastindex is the outer capture because that group closes last.
    return ((combined.match, actions, None),)


'''


DISPATCH = '''        tokendefs = self._tokens
        # Bound compilation work and amortize it over longer documents.
        if (type(text) is str and len(text) >= 16384 and
                type(tokendefs) is dict and len(tokendefs) <= 64):
            tokendefs = {key: _ordered_matches(rules) for key, rules in tokendefs.items()}'''


MATCH = '''                    if type(action) is dict:
                        original, action, new_state = action[m.lastindex]
                        # Callbacks rely on original captures and match metadata.
                        if action is not None and type(action) is not _TokenType:
                            m = original(text, pos)
'''


if __name__ == '__main__':
    patch(sys.argv[1])
