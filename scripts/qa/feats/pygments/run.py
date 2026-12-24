"""Reproduce the Pygments ordered-rule trial from two trusted local Git checkouts."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

from patch import patch, patched


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
PYGMENTS = 'a43b45dcf081b6010c6ab4428f149f7f6d2499c4'
LODASH = 'f299b52f39486275a9e6483b60a410e06520c538'
SOURCE = 'pygments/lexer.py'
# These files are read as plain text by Pygments. Only the first is timed.
CASES = (
    (LODASH, 'test/test.js', 'javascript'),
    (LODASH, 'lodash.js', 'javascript'),
    (LODASH, 'dist/lodash.min.js', 'javascript'),
    (LODASH, 'vendor/firebug-lite/src/firebug-lite-debug.js', 'javascript'),
    (LODASH, 'vendor/firebug-lite/skin/xp/firebug.css', 'css'),
    (PYGMENTS, 'pygments/formatters/html.py', 'python'),
    (PYGMENTS, 'tests/examplefiles/c/ceval.c', 'c'),
    (PYGMENTS, 'tests/examplefiles/bash/ltmain.sh', 'bash'),
    (PYGMENTS, 'tests/examplefiles/rust/eval.rs', 'rust'),
    (PYGMENTS, 'tests/examplefiles/emacs/subr.el', 'emacs'),
)
PRIMARY_SHA256 = '11444e3ed9a629f1e1eda35fc4808857e650c266abc6b050bb59b15eeff45633'
TESTS = [
    *('tests/test_' + name + '.py' for name in
      'regexlexer inherit using_api cmdline html_formatter'.split()),
    *('tests/examplefiles/' + lang for lang in
      'js ts jsx tsx css html c cpp json python bash ocaml rust emacs rb go'.split()),
    *('tests/snippets/' + lang for lang in
      'js javascript typescript jsx html python css java'.split()),
]


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def git(repo, *args):
    return subprocess.check_output(['git', '--no-optional-locks', *args], cwd=repo)


def run(cwd, argv, *, log=None, env=None):
    child = subprocess.run(argv, cwd=cwd, env=env, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=600)
    if log is not None:
        log.write_bytes(child.stdout)
    if child.stderr:
        sys.stderr.buffer.write(child.stderr)
    if child.returncode:
        if log is not None:
            print('Inspect', log, file=sys.stderr)
        raise SystemExit(child.returncode)
    return child.stdout


def highlight(path, lexer, fmt='html'):
    return ['python', '-B', '-m', 'pygments', '-l', lexer, '-f', fmt, str(path)]


def v4(lab, action, *options):
    argv = ['node', str(ROOT / 'dist/cli.js'), action, '--json', *options]
    data = json.loads(run(lab / 'project', argv, log=lab / (action + '.json')))
    print(action, data['outcome'], data['summary'], flush=True)
    return data


def prepare(lab, repo, primary):
    project = lab / 'project'
    require(not project.exists(), 'Choose a fresh lab for prepare')
    project.mkdir()
    # Copy only tracked files. Leave all source checkouts and their Git metadata alone.
    for raw in git(repo, 'ls-files', '-z').split(b'\0'):
        if not raw:
            continue
        name = os.fsdecode(raw)
        source = repo / name
        require(source.is_file() and source.resolve() == source, 'Expected plain tracked files')
        (project / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, project / name)
    v4(lab, 'inspect')
    scan = v4(lab, 'scan', '--whole', '--focus', SOURCE, '--', *highlight(primary, 'javascript'))
    require(scan['scan']['level'] == 'workload', 'Expected a whole-command comparison')
    options = ['--session', scan['session'], '--focus', SOURCE]
    v4(lab, 'context', *options)
    v4(lab, 'plan', '--native', *options)
    response = v4(lab, 'prepare', '--native', '--strategy', 'algorithm', *options)
    trial = Path(response['workspace']).resolve(strict=True)
    require(trial.is_relative_to(lab / 'home'), 'Unexpected trial location')
    patch(trial)
    print('Trial', trial)


def materialize(lab, repos, case):
    commit, name, lexer = case
    content = git(repos[commit], 'cat-file', 'blob', commit + ':' + name)
    path = lab / 'inputs' / Path(name).name
    if case == CASES[0]:
        require(sha(content) == PRIMARY_SHA256, 'Unexpected primary input')
    if not path.exists():
        path.write_bytes(content)
    require(path.read_bytes() == content, 'Input differs from pinned blob ' + name)
    return path, dict(commit=commit, source=name, lexer=lexer, inputBytes=len(content),
                      inputSha256=sha(content))


def compare(lab, trial, repos):
    pairs = []
    for case in CASES:
        path, meta = materialize(lab, repos, case)
        formats = ('html', 'raw') if path.name == 'lodash.min.js' else ('html',)
        for fmt in formats:
            argv = highlight(path, meta['lexer'], fmt)
            base = run(lab / 'project', argv)
            actual = run(trial, argv)
            require(base and actual == base, 'Different output for ' + meta['source'])
            print('Identical', meta['source'], fmt, len(base), sha(base), flush=True)
            pairs.append(dict(meta, formatter=fmt, outputBytes=len(base),
                              baseSha256=sha(base), trialSha256=sha(actual)))
    return pairs


def check(lab, trial, repos, pylibs):
    require((pylibs / 'pytest').is_dir(), 'Use a local pytest installation with --pylibs')
    tests = {}
    for label, cwd in [('base', lab / 'project'), ('trial', trial)]:
        env = dict(os.environ, PYTHONPATH=str(pylibs), PYTEST_DISABLE_PLUGIN_AUTOLOAD='1',
                   HYPOTHESIS_STORAGE_DIRECTORY=str(lab / 'hypothesis'))
        # pytest itself imports pygments. Check that the local tree wins over pylibs.
        run(cwd, ['python', '-B', '-c', 'from pathlib import Path; import pygments; '
                  'assert Path(pygments.__file__).resolve() == Path("pygments/__init__.py").resolve()'],
            env=env)
        output = run(cwd, ['python', '-B', '-m', 'pytest', '-p', 'no:cacheprovider', '-q', '-rs',
                           *TESTS], log=lab / (label + '-pytest.txt'), env=env)
        tests[label] = output.decode().strip().splitlines()[-1]
        print(label, tests[label], flush=True)
    checks = (HERE / 'rules.py').read_text(encoding='utf-8')
    run(trial, ['python', '-B', '-c', checks], log=lab / 'rules.txt')
    result = dict(pygments=PYGMENTS, lodash=LODASH, tests=tests, nativeFile=SOURCE,
                  baseFileSha256=sha((lab / 'project' / SOURCE).read_bytes()),
                  trialFileSha256=sha((trial / SOURCE).read_bytes()),
                  cases=compare(lab, trial, repos))
    (lab / 'check.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['prepare', 'check', 'verify'])
    parser.add_argument('--lab', type=Path, default=ROOT / 'target/feats/pyg-lab')
    parser.add_argument('--pygments', type=Path, default=ROOT / 'target/feats/r/pygments')
    parser.add_argument('--lodash', type=Path, default=ROOT / 'target/v4lab/r/lodash')
    parser.add_argument('--pylibs', type=Path, default=ROOT / 'target/feats/pylibs')
    parser.add_argument('--runs', type=int, default=3)
    args = parser.parse_args()
    require(3 <= args.runs <= 100, 'Use 3 to 100 runs')
    if sys.platform == 'win32':
        import ctypes
        from ctypes import wintypes
        win = ctypes.windll.kernel32
        win.GetCurrentProcess.restype = wintypes.HANDLE
        win.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        require(win.SetPriorityClass(win.GetCurrentProcess(), subprocess.BELOW_NORMAL_PRIORITY_CLASS),
                'Cannot lower process priority')
    else:
        os.nice(5)

    lab = args.lab.resolve()
    repos = {PYGMENTS: args.pygments.resolve(strict=True), LODASH: args.lodash.resolve(strict=True)}
    for commit, repo in repos.items():
        require(not lab.is_relative_to(repo) and not repo.is_relative_to(lab), 'Choose a separate lab')
        require(git(repo, 'rev-parse', 'HEAD').decode().strip() == commit, 'Wrong revision in ' + str(repo))
    require(not git(repos[PYGMENTS], 'status', '--porcelain', '--untracked-files=no'),
            'Expected clean tracked Pygments files')

    tmp = lab / 'tmp'
    tmp.mkdir(parents=True, exist_ok=True)
    (lab / 'inputs').mkdir(exist_ok=True)
    os.environ.pop('PYTHONPATH', None)
    os.environ.pop('PYTHONOPTIMIZE', None)
    os.environ.update(FAST_ANYTHING_HOME=str(lab / 'home'), PYTHONNOUSERSITE='1',
                      PYTHONDONTWRITEBYTECODE='1', PYTHONUTF8='1', PYTHONIOENCODING='utf-8',
                      TEMP=str(tmp), TMPDIR=str(tmp), TMP=str(tmp))
    primary, _ = materialize(lab, repos, CASES[0])
    if args.action == 'prepare':
        prepare(lab, repos[PYGMENTS], primary)
        return
    response = json.loads((lab / 'prepare.json').read_bytes())
    trial = Path(response['workspace']).resolve(strict=True)
    require(trial.is_relative_to(lab / 'home'), 'Unexpected trial location')
    base = (lab / 'project' / SOURCE).read_bytes()
    require(patched(base) == (trial / SOURCE).read_bytes(), 'Trial differs from patch.py')
    if args.action == 'check':
        check(lab, trial, repos, args.pylibs.resolve())
        return
    v4(lab, 'verify', '--session', response['session'], '--attempt', response['attempt']['id'],
       '--runs', str(args.runs))


if __name__ == '__main__':
    main()
