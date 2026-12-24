// C, C++ and CUDA host functions. The definition is renamed and a same-named
// wrapper records or replays it, so existing callers need no change.
import { runtime } from './cfamily/runtime.js';
import { definitions, type Definition, type Parameter, type Type } from './cfamily/scan.js';
import type { Adapter, ProbeMode } from './types.js';

// Writers and readers for the values of one function. A struct gets a pair of
// functions; everything else is written in place.
class Codec {
  readonly functions: string[] = [];
  private ids = new Map<string, number>();
  private depth = 0;
  constructor(private cpp: boolean) {}

  storage(type: Type): string {
    switch (type.k) {
      case 'scalar':
      case 'enum':
      case 'struct':
        return type.storage;
      case 'cstr':
        return 'char *';
      case 'string':
        return 'std::string';
      case 'vector':
        return `std::vector<${this.storage(type.of)}>`;
      case 'array':
        return `std::array<${this.storage(type.of)}, ${type.n}>`;
    }
  }

  private struct(type: Extract<Type, { k: 'struct' }>): number {
    const key = type.storage;
    const known = this.ids.get(key);
    if (known !== undefined) return known;
    const id = this.ids.size;
    this.ids.set(key, id);
    const put = type.fields
      .map(
        (f, i) =>
          `fa_raw(fa_b, "${i ? ',' : ''}\\"${f.name}\\":"); ${this.put(f.type, `fa_v->${f.name}`, 'fa_b', 'fa_mode')}`,
      )
      .join('\n    ');
    const get = type.fields
      .map(
        (f, i) =>
          `${i ? "fa_expect(fa_pp, ',');" : ''} fa_key(fa_pp, "${f.name}"); ${this.get(f.type, `fa_v->${f.name}`, 'fa_pp')}`,
      )
      .join('\n    ');
    this.functions.push(
      `static void fa_put_${id}(fa_buf *fa_b, const ${type.storage} *fa_v, int fa_mode) {
    fa_raw(fa_b, "{");
    ${put}
    fa_raw(fa_b, "}");
}
static void fa_get_${id}(const char **fa_pp, ${type.storage} *fa_v) {
    fa_expect(fa_pp, '{');
    ${get}
    fa_expect(fa_pp, '}');
}`,
    );
    return id;
  }

  /** Statements that write `value`. mode: 0 exact or skip, 1 always text, 2 text when too wide. */
  put(type: Type, value: string, buffer: string, mode: string): string {
    switch (type.k) {
      case 'scalar':
        if (type.element === 'int') return `fa_sint(${buffer}, (long long)(${value}), ${mode});`;
        if (type.element === 'uint') return `fa_uint(${buffer}, (unsigned long long)(${value}), ${mode});`;
        if (type.element === 'float') return `fa_float(${buffer}, (double)(${value}));`;
        return `fa_raw(${buffer}, (${value}) ? "true" : "false");`;
      case 'enum':
        return `fa_sint(${buffer}, (long long)(${value}), ${mode});`;
      case 'cstr':
        return `fa_cstr(${buffer}, ${value});`;
      case 'string':
        return `fa_string(${buffer}, (${value}).data(), (${value}).size());`;
      case 'struct':
        return `fa_put_${this.struct(type)}(${buffer}, &(${value}), ${mode});`;
      case 'vector':
      case 'array': {
        const i = `fa_i${this.depth++}`;
        const size = type.k === 'vector' ? `(${value}).size()` : String(type.n);
        const item = this.put(type.of, `(${value})[${i}]`, buffer, mode);
        this.depth--;
        const guard = type.k === 'vector' ? `if (${size} > 300000) (${buffer})->bad = 1; else ` : '';
        return `fa_raw(${buffer}, "["); ${guard}{ size_t ${i}; for (${i} = 0; ${i} < ${size}; ${i}++) { if (${i}) fa_raw(${buffer}, ","); ${item} } } fa_raw(${buffer}, "]");`;
      }
    }
  }

  /** Statements that fill `target`, which already exists, without narrowing. */
  get(type: Type, target: string, input: string): string {
    const integer = (wide: string, reader: string, storage: string) =>
      `{ ${wide} fa_w = ${reader}(${input}); ${target} = (${storage})fa_w; if ((${wide})${target} != fa_w) exit(70); }`;
    switch (type.k) {
      case 'scalar':
        if (type.element === 'int') return integer('long long', 'fa_read_sint', type.storage);
        if (type.element === 'uint') return integer('unsigned long long', 'fa_read_uint', type.storage);
        if (type.element === 'float')
          return `${target} = (${type.storage})fa_read_float(${input}); if (${target} - ${target} != 0) exit(70);`;
        return `${target} = fa_read_bool(${input}) != 0;`;
      case 'enum':
        return `${target} = (${type.storage})fa_read_sint(${input});`;
      case 'cstr':
        return `${target} = fa_read_cstr(${input});`;
      case 'string':
        return `{ size_t fa_n; char *fa_t = fa_read_string(${input}, &fa_n); (${target}).assign(fa_t, fa_n); free(fa_t); }`;
      case 'struct':
        return `fa_get_${this.struct(type)}(${input}, &(${target}));`;
      case 'array': {
        const i = `fa_i${this.depth++}`;
        const item = this.get(type.of, `(${target})[${i}]`, input);
        this.depth--;
        return `fa_expect(${input}, '['); { size_t ${i}; for (${i} = 0; ${i} < ${type.n}; ${i}++) { if (${i}) fa_expect(${input}, ','); ${item} } } fa_expect(${input}, ']');`;
      }
      case 'vector': {
        const e = `fa_e${this.depth++}`;
        const item = this.get(type.of, e, input);
        this.depth--;
        return `fa_expect(${input}, '['); (${target}).clear();
        if (!fa_take(${input}, ']')) {
            do { ${this.storage(type.of)} ${e}{}; ${item} if ((${target}).size() >= 300000) exit(70); (${target}).push_back(${e}); } while (fa_take(${input}, ','));
            fa_expect(${input}, ']');
        }`;
      }
    }
  }

  /** A zeroed local of this type. */
  local(type: Type, name: string): string {
    const storage = this.storage(type);
    if (type.k === 'cstr') return `char *${name} = NULL;`;
    return this.cpp ? `${storage} ${name}{};` : `${storage} ${name}; memset(&${name}, 0, sizeof ${name});`;
  }
}

function wrapper(found: Definition, mode: ProbeMode): string {
  const { binding, cpp, parameters, result } = found;
  const codec = new Codec(cpp);
  const call = (prefix: string) =>
    `fa_original_${binding.name}(${parameters.map((_, i) => `${prefix}${i}`).join(', ')})`;
  const invoke = (prefix: string) =>
    result ? `${codec.storage(result)} fa_value = ${call(prefix)};` : `${call(prefix)};`;
  const scalarResult = result?.k === 'scalar';
  const value = result
    ? codec.put(result, 'fa_value', '&fa_line', scalarResult ? (result.wide ? '1' : '0') : '2')
    : 'fa_raw(&fa_line, "null");';
  // One argument as the caller sees it: a value, what a pointer points at, or a buffer's items.
  const one = (p: Parameter, name: string, prefix: string, stage: 0 | 2) => {
    if (p.pass === 'pointer')
      return `if (!${name}) fa_line.bad = 1; else { ${codec.put(p.type, `(*${name})`, '&fa_line', String(stage))} }`;
    if (p.pass !== 'buffer') return codec.put(p.type, name, '&fa_line', String(stage));
    const count = `${prefix}${p.count}`;
    const item = codec.put(p.type, `${name}[fa_j]`, '&fa_line', String(stage));
    return `fa_raw(&fa_line, "[");
    if ((unsigned long long)(${count}) > 300000 || (!${name} && ${count} != 0)) fa_line.bad = 1;
    else { size_t fa_j; for (fa_j = 0; fa_j < (size_t)(${count}); fa_j++) { if (fa_j) fa_raw(&fa_line, ","); ${item} } }
    fa_raw(&fa_line, "]");`;
  };
  const list = (prefix: string, stage: 0 | 2) =>
    parameters
      .map((p, i) => one(p, `${prefix}${i}`, prefix, stage))
      .join('\n    fa_raw(&fa_line, ",");\n    ');
  // Replay owns every argument: `fa_s<i>` is what the function receives.
  const read = (p: Parameter, i: number) => {
    const s = `fa_s${i}`;
    if (p.pass === 'pointer') {
      return `${codec.local(p.type, `fa_o${i}`)} ${codec.storage(p.type)} *${s} = &fa_o${i}; ${codec.get(p.type, `fa_o${i}`, '&fa_p')}`;
    }
    if (p.pass !== 'buffer') return `${codec.local(p.type, s)} ${codec.get(p.type, s, '&fa_p')}`;
    const item = codec.storage(p.type);
    if (cpp) {
      const list: Type = { k: 'vector', of: p.type, span: false };
      return `${codec.local(list, `fa_v${i}`)} ${codec.get(list, `fa_v${i}`, '&fa_p')} ${item} *${s} = fa_v${i}.data(); size_t fa_n${i} = fa_v${i}.size();`;
    }
    return `${item} *${s} = NULL; size_t fa_n${i} = 0, fa_c${i} = 0;
        fa_expect(&fa_p, '[');
        if (!fa_take(&fa_p, ']')) {
            do {
                if (fa_n${i} == fa_c${i}) { fa_c${i} = fa_c${i} ? fa_c${i} * 2 : 16; ${s} = (${item} *)realloc(${s}, fa_c${i} * sizeof(${item})); if (!${s} || fa_c${i} > 600000) exit(70); }
                memset(&${s}[fa_n${i}], 0, sizeof(${item}));
                ${codec.get(p.type, `${s}[fa_n${i}]`, '&fa_p')}
                fa_n${i}++;
            } while (fa_take(&fa_p, ','));
            fa_expect(&fa_p, ']');
        }`;
  };
  // A generated case may shorten a buffer or grow its length: never read past what was sent.
  const bounds = parameters.flatMap((p, i) =>
    p.pass === 'buffer' ? [`if ((unsigned long long)(fa_s${p.count}) > fa_n${i}) exit(70);`] : [],
  );
  const release = parameters.flatMap((p, i) =>
    p.type.k === 'cstr' || (p.pass === 'buffer' && !cpp) ? [`free(fa_s${i});`] : [],
  );

  const body =
    mode === 'record'
      ? [
          `if (!fa_begin()) return ${call('fa_a')};`,
          cpp ? 'fa_guard fa_held;' : '',
          'fa_buf fa_line = fa_new(FA_INPUT_LIMIT);',
          'fa_raw(&fa_line, "{\\"args\\":[");',
          list('fa_a', 0),
          'fa_raw(&fa_line, "]");',
          'fa_line.max = FA_TOTAL_LIMIT;',
          'long long fa_start = fa_now();',
          invoke('fa_a'),
          'long long fa_ns = fa_now() - fa_start;',
          'fa_raw(&fa_line, ",\\"value\\":");',
          value,
          'fa_raw(&fa_line, ",\\"after\\":[");',
          list('fa_a', 2),
          'fa_raw(&fa_line, "],\\"ns\\":");',
          'fa_sint(&fa_line, fa_ns < 0 ? 0 : fa_ns, 0);',
          'fa_raw(&fa_line, "}\\n");',
          'fa_commit(&fa_line, 0);',
          cpp ? '' : 'fa_unlock();',
          result ? 'return fa_value;' : '',
        ]
      : [
          `if (!fa_lock()) return ${call('fa_a')};`,
          cpp ? 'fa_abort fa_closed;' : '',
          'const char *fa_p = fa_load();',
          'while (fa_more(&fa_p)) {',
          "fa_expect(&fa_p, '[');",
          ...parameters.map((p, i) => `${i ? "fa_expect(&fa_p, ',');\n    " : ''}${read(p, i)}`),
          "fa_expect(&fa_p, ']');",
          'fa_end_line(&fa_p);',
          ...bounds,
          '{',
          invoke('fa_s'),
          'fa_buf fa_line = fa_new(FA_TOTAL_LIMIT);',
          'fa_raw(&fa_line, "{\\"value\\":");',
          value,
          'fa_raw(&fa_line, ",\\"after\\":[");',
          list('fa_s', 2),
          'fa_raw(&fa_line, "]}\\n");',
          'fa_commit(&fa_line, 1);',
          '}',
          ...release,
          '}',
          'exit(0);',
        ];
  const text = `${found.declaration} {\n    ${body.filter(Boolean).join('\n    ')}\n}`;
  return `${codec.functions.join('\n')}\n${text}`;
}

export const cfamily: Adapter = {
  languages: ['c', 'cpp', 'cuda', 'objectivec'],
  discover: (text, file, root) => definitions(text, file, root).map((found) => found.binding),
  instrument(text, file, target, mode, _inline, root) {
    const found = definitions(text, file, root).find(
      ({ binding }) => binding.name === target.name && binding.signature === target.signature,
    );
    if (!found) return undefined;
    const { preludeAt, start, nameAt, end } = found;
    // The runtime sits after the file's own feature macros and outside namespaces.
    return [
      text.slice(0, preludeAt),
      `\n${runtime(found.cpp)}`,
      text.slice(preludeAt, start),
      `${found.declaration};\n`,
      text.slice(start, nameAt),
      `fa_original_${target.name}`,
      text.slice(nameAt + target.name.length, end),
      `\n${wrapper(found, mode)}\n`,
      text.slice(end),
    ].join('');
  },
};
