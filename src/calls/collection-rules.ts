import type { Rewrite, SymbolRef } from '../model.js';
import { declarations } from './native.js';
import { rust } from './rust.js';
import { go } from './go.js';

// Recognize complete, side-effect-free membership loops only. The scanner
// bounds the exact declaration. No string, comment or macro token is erased
// before matching the declaration and body against the supported grammar.
function words(source: string) {
  return source.match(/[A-Za-z_]\w*|\d+\w*|::|:=|->|==|\+\+|\+=|\S/g)?.join(' ') ?? '';
}

function rustLoop(head: string, body: string) {
  const sig =
    /^fn \w+ \( (\w+) : & \[ ([iu](?:8|16|32|64|128|size)) \] , (\w+) : & \[ \2 \] (?:, )?\) -> (usize|Vec < \2 >)$/.exec(
      head,
    );
  if (!sig) return;
  const filter = sig[4] !== 'usize';
  const loop = filter
    ? /^let mut (\w+) = Vec :: new \( \) ; for (\w+) in (\w+)(?: \. iter \( \))? \{ if (\w+) \. contains \( \2 \) \{ \1 \. push \( \* \2 \) ; \} \} \1$/
    : /^let mut (\w+) = 0(?:usize)? ; for (\w+) in (\w+)(?: \. iter \( \))? \{ if (\w+) \. contains \( \2 \) \{ \1 \+= 1 ; \} \} \1$/;
  const match = loop.exec(body);
  if (!match) return;
  const [, acc, item, values, lookup] = match;
  if (
    new Set([acc, item, values, lookup]).size !== 4 ||
    ![values, lookup].every((n) => n === sig[1] || n === sig[3])
  )
    return;
  return {
    kind: filter ? 'filter' : 'count',
    code: `
    let fa_membership: ::std::collections::HashSet<_> = ${lookup}.iter().copied().collect();
    let mut ${acc} = ${filter ? 'Vec::new()' : '0'};
    for ${item} in ${values} {
        if fa_membership.contains(${item}) {
            ${filter ? `${acc}.push(*${item});` : `${acc} += 1;`}
        }
    }
    ${acc}
`,
  };
}

function goLoop(head: string, body: string) {
  const sig =
    /^func \w+ \( (\w+) (?:\[ \] (\w+) )?, (\w+) \[ \] ((?:u?int)(?:8|16|32|64)?) (?:, )?\) int$/.exec(
      head,
    );
  if (!sig || (sig[2] && sig[2] !== sig[4])) return;
  const match =
    /^(?:(\w+) := 0|var (\w+) int)(?: ;)? for _ , (\w+) := range (\w+) \{ for _ , (\w+) := range (\w+) \{ if (\w+) == (\w+) \{ (\w+) \+\+(?: ;)? break(?: ;)? \}(?: ;)? \}(?: ;)? \}(?: ;)? return (\w+)(?: ;)?$/.exec(
      body,
    );
  if (!match) return;
  const [, init, decl, item, values, key, lookup, left, right, increment, ret] = match;
  const acc = init ?? decl;
  if (
    acc !== increment ||
    acc !== ret ||
    new Set([acc, item, key, values, lookup]).size !== 5 ||
    ![values, lookup].every((n) => n === sig[1] || n === sig[3]) ||
    !((left === item && right === key) || (left === key && right === item))
  )
    return;
  return {
    kind: 'count',
    code: `
	faMembership := map[${sig[4]}]struct{}{}
	for _, ${key} := range ${lookup} {
		faMembership[${key}] = struct{}{}
	}
	${acc} := 0
	for _, ${item} := range ${values} {
		if _, faPresent := faMembership[${item}]; faPresent {
			${acc}++
		}
	}
	return ${acc}
`,
  };
}

export function collectionRule(
  text: string,
  focus: SymbolRef,
): { source: string; rule: Rewrite } | undefined {
  const language = focus.file.endsWith('.rs') ? 'rust' : focus.file.endsWith('.go') ? 'go' : undefined;
  if (!language) return;
  const adapter = language === 'rust' ? rust : go;
  const binding = adapter
    .discover(text, focus.file)
    .find((b) => b.line === focus.line && b.name === focus.name);
  if (!binding) return;
  const tokens = declarations(text, language);
  const generated = /^(?:fa_membership|faMembership|faPresent)$/;
  if (tokens.some((t) => !t.depth && generated.test(t.value))) return;
  const start = tokens.findIndex(
    (t, i) =>
      !t.depth &&
      t.line === binding.line &&
      t.value === (language === 'rust' ? 'fn' : 'func') &&
      tokens[i + 1]?.value === binding.name,
  );
  if (start < 0) return;
  const open = tokens.findIndex((t, i) => i > start && !t.depth && t.value === '{');
  const end = tokens[open + 1];
  if (open < 0 || !end || end.value !== '}' || end.start - tokens[start]!.start > 8192) return;
  const left = tokens[open]!;
  const head = words(text.slice(tokens[start]!.start, left.start));
  const body = words(text.slice(left.end, end.start));
  if ([...head.split(' '), ...body.split(' ')].some((word) => generated.test(word))) return;
  const loop = language === 'rust' ? rustLoop(head, body) : goLoop(head, body);
  if (!loop) return;
  const code = text.includes('\r\n') ? loop.code.replaceAll('\n', '\r\n') : loop.code;
  return {
    source: text.slice(0, left.end) + code + text.slice(end.start),
    rule: {
      id: language + '-index-membership-' + loop.kind,
      line: binding.line,
      strategy: 'algorithm',
      title: 'Index repeated integer membership checks',
      reason:
        'Build one set for the lookup slice. Each probe still contributes once per match, in its original order. The set uses extra memory.',
    },
  };
}
