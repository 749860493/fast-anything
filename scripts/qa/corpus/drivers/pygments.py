from pygments import highlight
from pygments.lexers.python import PythonLexer
from pygments.formatters.html import HtmlFormatter
from hashlib import sha256

lexer = PythonLexer()
formatter = HtmlFormatter(nowrap=True)
sample = "".join(f"def item_{n}(data: list[int]) -> int:\n    return sum(i*i for i in data if i > {n})\n\n" for n in range(48))
digest = sha256()
for i in range(40):
    digest.update(highlight(sample, lexer, formatter).encode())
print(digest.hexdigest())
