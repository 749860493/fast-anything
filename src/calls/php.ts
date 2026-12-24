import type { ProbeMode, Shape } from './types.js';
import { parameters, scriptAdapter, type Site } from './scripting/source.js';

type PhpSite = Site & {
  types: string[];
  returnsVoid: boolean;
  /** The namespace of the file, with a trailing backslash, or empty. */
  space: string;
  /** The class that holds a method. */
  owner?: string;
  isStatic?: boolean;
};

// Types whose values cannot be written down and built again.
const refused =
  /^(?:callable|closure|iterable|object|generator|iterator|traversable|resource|never|static)$/i;
const scalar = /^(?:mixed|int|string|bool|array|float)$/i;

function phpSites(code: string) {
  // Restrict discovery to a single PHP section.
  if (
    !/^\s*<\?php\s/i.test(code) ||
    /<\?/i.test(code.slice(code.indexOf('<?') + 2)) ||
    /\?>(?!\s*$)|\b(?:yield|__halt_compiler|eval|debug_backtrace|get_defined_vars|func_get_args?)\b/i.test(
      code,
    )
  )
    return [];
  // One namespace for the whole file, or none.
  const spaces = [...code.matchAll(/\bnamespace\b(?!\s*\\)\s*([^;{]*)([;{]?)/gi)];
  if (
    spaces.length > 1 ||
    (spaces[0] && (spaces[0][2] !== ';' || !/^[a-z_]\w*(?:\\[a-z_]\w*)*\s*$/i.test(spaces[0][1]!)))
  )
    return [];
  const space = spaces[0] ? spaces[0][1]!.trim() + '\\' : '';

  const header = /function\s+([a-z_]\w*)\s*\(([^()]*)\)\s*(?::\s*(\??[\\\w]+(?:\s*\|\s*[\\\w]+)*)\s*)?\{/iy;
  const anyName = /function(?:\s+(?:&\s*)?|&\s*)([a-z_]\w*)/iy;
  const className = /(?:class|interface|trait|enum)\s+([a-z_]\w*)/iy;
  const found: PhpSite[] = [];
  const names = new Set<string>();
  const ambiguous = new Set<string>();
  // Each open bracket, and the class a brace belongs to.
  const stack: { close: string; owner?: string }[] = [];
  let pending: string | undefined;
  let line = 1;
  for (const token of code.matchAll(/\n|[{}()[\];]|\b(?:function|class|interface|trait|enum)\b/gi)) {
    const c = token[0];
    if (c === '\n') line++;
    else if (c === ';') pending = undefined;
    else if (c === '{') {
      stack.push({ close: '}', ...(pending ? { owner: pending } : {}) });
      pending = undefined;
    } else if (c === '(') stack.push({ close: ')' });
    else if (c === '[') stack.push({ close: ']' });
    else if (c.length === 1) {
      if (stack.pop()?.close !== c) return [];
    } else if (c.toLowerCase() !== 'function') {
      // `Foo::class` and `new class {` name nothing.
      let prev = token.index - 1;
      while (prev >= 0 && /\s/.test(code[prev]!)) prev--;
      className.lastIndex = token.index;
      const name = className.exec(code)?.[1];
      if (code[prev] === ':' || !name) continue;
      // Only a plain class at the top holds methods that can be replayed.
      pending = c.toLowerCase() === 'class' && !stack.length ? name : '';
    } else {
      anyName.lastIndex = token.index;
      const name = anyName.exec(code)?.[1]?.toLowerCase();
      if (!name) continue;
      if (names.has(name)) ambiguous.add(name);
      names.add(name);
      // What stands between the previous statement and `function`.
      let start = token.index;
      while (start > 0 && !/[;{}]/.test(code[start - 1]!)) start--;
      const before = code.slice(start, token.index).replace(/^\s*<\?php\b/i, '');
      const owner = stack.length === 1 ? stack[0]!.owner : undefined;
      const method = owner !== undefined && owner !== '';
      if (stack.length && !method) continue;
      if (method ? !/^\s*(?:(?:public|private|protected|static|final)\s+)*$/i.test(before) : before.trim())
        continue;
      if (method && /^__/.test(name)) continue;
      header.lastIndex = token.index;
      const match = header.exec(code);
      if (!match) continue;
      const list = match[2]!.trim();
      const result = match[3]?.replace(/\s/g, '').toLowerCase();
      const args: string[] = [],
        types: string[] = [],
        shapes: Shape[] = [];
      let ok = !result || !result.split(/[?|]/).some((t) => refused.test(t.replace(/^\\/, '')));
      for (const item of list ? parameters(list) : []) {
        const arg = /^(?:(\??[\\\w]+(?:\s*\|\s*[\\\w]+)*)\s*)?(?:(&)\s*)?(\$[a-z_]\w*)$/i.exec(item);
        const type = arg?.[1]?.replace(/\s/g, '') ?? '';
        if (!arg || type.split(/[?|]/).some((t) => refused.test(t.replace(/^\\/, '')))) {
          ok = false;
          break;
        }
        args.push((arg[2] ?? '') + arg[3]!);
        types.push(scalar.test(type) ? type.toLowerCase() : type);
        const lower = type.toLowerCase();
        shapes.push(
          lower === 'int' || lower === 'string' || lower === 'bool' || lower === 'float' ? lower : 'json',
        );
      }
      if (!ok) continue;
      const isStatic = /\bstatic\b/i.test(before);
      const written = match[1]!;
      const signature =
        (method ? owner + '::' : '') +
        written +
        '(' +
        args.map((p, i) => types[i] + p).join(',') +
        ')' +
        (result ? ':' + result : '');
      found.push({
        entry: header.lastIndex,
        names: args,
        types,
        returnsVoid: result === 'void',
        space,
        ...(method ? { owner, isStatic } : {}),
        binding: {
          name: written,
          line,
          parameters: [...(method && !isStatic ? ['json' as const] : []), ...shapes],
          signature,
        },
      });
    }
  }
  return stack.length ? [] : found.filter((s) => !ambiguous.has(s.binding.name.toLowerCase()));
}

function emit(site: PhpSite, mode: ProbeMode) {
  const record = mode === 'record';
  const receiver = site.owner !== undefined && !site.isStatic;
  const checks = site.types
    .map((type, i) =>
      type === 'float'
        ? `!(is_float($__fa_probe_args[${i}]) || is_int($__fa_probe_args[${i}]))`
        : /^(?:int|string|bool|array)$/.test(type)
          ? `!is_${type}($__fa_probe_args[${i}])`
          : '',
    )
    .filter(Boolean);
  const call = (self: string) =>
    site.owner === undefined
      ? `\\${site.space}${site.binding.name}(...$__fa_probe_args)`
      : site.isStatic
        ? `self::${site.binding.name}(...$__fa_probe_args)`
        : `${self}->${site.binding.name}(...$__fa_probe_args)`;
  const all = (self: string) =>
    receiver ? `array_merge([${self}], $__fa_probe_args)` : '$__fa_probe_args';
  // PHP unpacking passes references only to parameters declared by reference.
  // Never unpack a JSON object, which would enable named argument binding.
  return `
  static $__fa_probe_busy = false, $__fa_probe_count = 0;
  if (!$__fa_probe_busy${record ? ' && $__fa_probe_count < 16 && func_num_args() === ' + site.names.length : ''}) {
    $__fa_probe_busy = true;
    try {
      $__fa_probe_encode = static function ($value, $before) {
        $budget = $before ? 2097152 : 8388608;
        $seen = [];
        $copy = static function ($v, $depth) use (&$copy, &$budget, &$seen, $before) {
          if ($depth >= 16 || --$budget < 0) throw new \\RangeException();
          if (is_int($v)) {
            if ($v >= -9007199254740991 && $v <= 9007199254740991) return $v;
            if ($before) throw new \\RangeException();
            return (string)$v;
          }
          if (is_bool($v) || $v === null) return $v;
          if (is_float($v) && is_finite($v)) return $v;
          if (is_string($v) && ($budget -= strlen($v)) >= 0) return $v;
          if (is_object($v)) {
            // An object of the program: its class and what it holds, private parts included.
            if ($v instanceof \\UnitEnum) return ['__fa' => 'enum', 'class' => get_class($v), 'case' => $v->name];
            $class = new \\ReflectionClass($v);
            $plain = $class->getName() === 'stdClass';
            if ($v instanceof \\Closure || $class->isAnonymous() ) throw new \\RangeException();
            // The same object met again is the same object when it is built again.
            if (isset($seen[spl_object_id($v)])) return ['__fa' => 'ref', 'id' => $seen[spl_object_id($v)]];
            $id = $seen[spl_object_id($v)] = count($seen) + 1;
            $props = [];
            for ($c = $class; $c && !$plain; $c = $c->getParentClass()) {
              if ($c->isInternal()) throw new \\RangeException();
              foreach ($c->getProperties() as $p) {
                if ($p->isStatic() || $p->getDeclaringClass()->getName() !== $c->getName() || !$p->isInitialized($v)) continue;
                $props[] = [$c->getName(), $p->getName(), $copy($p->getValue($v), $depth + 1)];
              }
            }
            foreach (get_mangled_object_vars($v) as $k => $item) {
              $k = (string)$k;
              if ($k !== '' && $k[0] !== "\\0" && !$class->hasProperty($k)) $props[] = ['', $k, $copy($item, $depth + 1)];
            }
            return ['__fa' => 'obj', 'id' => $id, 'class' => $class->getName(), 'props' => $props];
          }
          if (!is_array($v) || count($v) > $budget || count($v) > 300000) throw new \\RangeException();
          $list = array_is_list($v);
          $out = $refs = [];
          foreach ($v as $i => $item) {
            if ($before && ($ref = \\ReflectionReference::fromArrayElement($v, $i)) !== null) {
              if ($depth || isset($refs[$ref->getId()])) throw new \\RangeException();
              $refs[$ref->getId()] = true;
            }
            $out[] = $list ? $copy($item, $depth + 1) : [$copy($i, $depth + 1), $copy($item, $depth + 1)];
          }
          return $list ? $out : ['__fa' => 'map', 'pairs' => $out];
        };
        try {
          return json_encode($copy($value, 0), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION);
        } catch (\\RangeException $e) { return false; }
      };
      $__fa_probe_write = static function ($row) {
        $f = fopen(getenv('FAST_ANYTHING_OUTPUT'), 'ab');
        if (!$f || !flock($f, LOCK_EX)) exit(86);
        $row .= "\\n";
        $fits = fstat($f)['size'] + strlen($row) <= ${record ? 8388608 : 33554432};
        if ($fits && fwrite($f, $row) !== strlen($row)) exit(86);
        fclose($f);
        return $fits;
      };
      ${
        record
          ? `
      $__fa_probe_args = [${site.names.join(', ')}];
      $__fa_probe_before = $__fa_probe_encode(${all('$this')}, true);
      if ($__fa_probe_before !== false && strlen($__fa_probe_before) <= 2097152) {
        $__fa_probe_start = hrtime(true);
        $__fa_probe_value = ${call('$this')};
        $__fa_probe_ns = hrtime(true) - $__fa_probe_start;
        $__fa_probe_after = $__fa_probe_encode(${all('$this')}, false);
        $__fa_probe_result = $__fa_probe_encode($__fa_probe_value, false);
        if ($__fa_probe_after !== false && $__fa_probe_result !== false) {
          $__fa_probe_row = '{"args":'.$__fa_probe_before.',"after":'.$__fa_probe_after.',"value":'.$__fa_probe_result.',"ns":'.$__fa_probe_ns.'}';
          $__fa_probe_count = $__fa_probe_write($__fa_probe_row) ? $__fa_probe_count + 1 : 16;
        }
        ${site.returnsVoid ? 'return;' : 'return $__fa_probe_value;'}
      }`
          : `
      // Builds a value again from what the recording wrote.
      $__fa_probe_made = [];
      $__fa_probe_revive = static function ($v) use (&$__fa_probe_revive, &$__fa_probe_made) {
        if (!is_array($v)) return $v;
        if (array_is_list($v)) {
          foreach ($v as $i => $item) $v[$i] = $__fa_probe_revive($item);
          return $v;
        }
        $kind = $v['__fa'] ?? null;
        if ($kind === 'map' && is_array($v['pairs'] ?? null)) {
          $out = [];
          foreach ($v['pairs'] as $pair) {
            if (!is_array($pair) || count($pair) !== 2 || !(is_int($pair[0]) || is_string($pair[0])) || array_key_exists($pair[0], $out)) exit(86);
            $out[$pair[0]] = $__fa_probe_revive($pair[1]);
          }
          if (!$out || array_is_list($out)) exit(86);
          return $out;
        }
        if ($kind === 'enum' && is_string($v['class'] ?? null) && is_string($v['case'] ?? null) && enum_exists($v['class'])) {
          foreach ($v['class']::cases() as $case) if ($case->name === $v['case']) return $case;
          exit(86);
        }
        if ($kind === 'ref' && is_int($v['id'] ?? null) && isset($__fa_probe_made[$v['id']])) return $__fa_probe_made[$v['id']];
        if ($kind !== 'obj' || !is_int($v['id'] ?? null) || isset($__fa_probe_made[$v['id']]) || !is_string($v['class'] ?? null) || !is_array($v['props'] ?? null) || !class_exists($v['class'])) exit(86);
        $class = new \\ReflectionClass($v['class']);
        if (($class->isInternal() && $class->getName() !== 'stdClass') || !$class->isInstantiable() && !$class->getConstructor()) exit(86);
        $made = $__fa_probe_made[$v['id']] = $class->newInstanceWithoutConstructor();
        foreach ($v['props'] as $prop) {
          if (!is_array($prop) || count($prop) !== 3 || !is_string($prop[0]) || !is_string($prop[1]) || $prop[1] === '') exit(86);
          $item = $__fa_probe_revive($prop[2]);
          $name = $prop[1];
          if ($prop[0] === '') {
            $made->$name = $item;
          } else {
            if (!($made instanceof $prop[0]) || !property_exists($prop[0], $name)) exit(86);
            \\Closure::bind(function () use ($name, $item) { $this->$name = $item; }, $made, $prop[0])();
          }
        }
        return $made;
      };
      $__fa_probe_file = fopen(getenv('FAST_ANYTHING_INPUT'), 'rb');
      if (!$__fa_probe_file) exit(86);
      while (($__fa_probe_line = fgets($__fa_probe_file, 2097155)) !== false) {
        if (strlen(rtrim($__fa_probe_line, "\\r\\n")) > 2097152) exit(86);
        try {
          $__fa_probe_made = [];
          $__fa_probe_args = $__fa_probe_revive(json_decode($__fa_probe_line, true, 80));
        } catch (\\Throwable $__fa_probe_error) { exit(86); }
        if (!is_array($__fa_probe_args) || !array_is_list($__fa_probe_args) || count($__fa_probe_args) !== ${site.names.length + (receiver ? 1 : 0)}
            || $__fa_probe_encode($__fa_probe_args, true) === false) exit(86);
        ${receiver ? '$__fa_probe_self = array_shift($__fa_probe_args);\n        if (!($__fa_probe_self instanceof self)) exit(86);' : ''}
        ${checks.length ? 'if (' + checks.join(' || ') + ') exit(86);' : ''}
        try {
          $__fa_probe_value = ${call('$__fa_probe_self')};
        } catch (\\TypeError $__fa_probe_error) { exit(86); }
        $__fa_probe_after = $__fa_probe_encode(${all('$__fa_probe_self')}, false);
        $__fa_probe_result = $__fa_probe_encode($__fa_probe_value, false);
        if ($__fa_probe_after === false || $__fa_probe_result === false ||
            !$__fa_probe_write('{"after":'.$__fa_probe_after.',"value":'.$__fa_probe_result.'}')) exit(86);
      }
      exit(feof($__fa_probe_file) ? 0 : 86);`
      }
    } finally { $__fa_probe_busy = false; }
  }`;
}
export const php = scriptAdapter('php', phpSites, emit);
