"""Correctness checks for rule dispatch. These cases are never benchmarked."""

import re
from pygments.lexer import RegexLexer, _ordered_matches, default
from pygments.token import Error, Keyword, Name, Text, Whitespace


def rules_for(pattern):
    return [(pattern.match, Text, None)] + [
        (re.compile(letter).match, Name, None) for letter in 'ABCDE'
    ]


for source in (r'(\w)\1', r'(?P<n>\w)(?P=n)', r'(a)?(?(1)b|c)',
               r'(?i)foo', r'(?i:foo)', r'(?#comment)foo', r'()' * 128, 'x' * 32769):
    rules = rules_for(re.compile(source))
    assert _ordered_matches(rules) is rules, source
for pattern in (re.compile(b'bytes'), re.compile('foo', re.I), re.compile('foo', re.X)):
    rules = rules_for(pattern)
    assert _ordered_matches(rules) is rules
rules = rules_for(re.compile('a'))
rules[0] = (lambda text, pos: None, Text, None)
assert _ordered_matches(rules) is rules


def callback(lexer, match):
    assert match.re.pattern == '((a)b)'
    assert match.groups() == ('ab', 'a') and match.lastindex == 1
    assert match.span(2) == (match.start(), match.start() + 1)
    yield match.start(), Keyword, match.group()


class Probe(RegexLexer):
    tokens = {
        'root': [
            ('x', Text), ('xy', Keyword), ('y', Name), ('((a)b)', callback),
            (r'(?=!)', Text, 'mark'), (' +', Whitespace),
        ],
        'mark': [('!', Name, 'back'), ('a', Text), ('b', Text), ('c', Text),
                 ('d', Text), default('#pop')],
        'back': [('a', Text), ('b', Text), ('c', Text), ('d', Text),
                 ('e', Text), default(('#pop', '#pop'))],
    }


probe = Probe()
assert all(len(_ordered_matches(state)) == 1 for state in probe._tokens.values())
for text in ('', 'xyab!@', 'xyab!@' + ' ' * 16384, 'xyab!@' + ' ' * 16384 + '!'):
    # Force the original path using a str subclass while keeping content identical.
    reference = type('Reference', (str,), {})(text)
    expected = list(probe.get_tokens_unprocessed(reference))
    observed = list(probe.get_tokens_unprocessed(text))
    assert observed == expected
    if text:
        assert observed[:6] == [(0, Text, 'x'), (1, Name, 'y'), (2, Keyword, 'ab'),
                                (4, Text, ''), (4, Name, '!'), (5, Error, '@')]
print('Dispatch precedence, captures, state transitions and exclusions passed.')
