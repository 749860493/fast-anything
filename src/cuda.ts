import type { Rewrite } from './model.js';

// One narrow CUDA saving. Two device inputs that receive the same host bytes in
// adjacent copies, and are only read by one pointwise kernel, can share a buffer.
// This is a positive grammar over plain text, so anything unfamiliar is declined.
const elementType = String.raw`(?:int|unsigned(?:\s+int)?|float|double)`;
const size = String.raw`(?:sizeof\s*\(\s*\w+\s*\)|\w+(?:\s*\*\s*sizeof\s*\(\s*\w+\s*\))?)`;
const upload = String.raw`\b(\w+)\s*\(\s*cudaMemcpy\s*\(\s*(\w+)\s*,\s*(\w+(?:\s*\.\s*data\s*\(\s*\))?)\s*,\s*(${size})\s*,\s*cudaMemcpyHostToDevice\s*\)\s*\)\s*;`;
const includes =
  /^[ \t]*#[ \t]*include[ \t]*<(?:cuda_runtime\.h|cstdio|cstdlib|cstddef|cstdint|vector|stdio\.h|stdlib\.h|stddef\.h|stdint\.h)>[ \t\r]*$/gm;
const unsupported =
  /\b(?:volatile|operator|goto|asm|_Pragma|thread|jthread|async|cudaStream\w*|cuda\w+Async|cudaLaunchHostFunc|cudaMemGetInfo)\b/;
const control =
  /[{}]|\b(?:if|else|for|while|do|switch|case|default|return|break|continue|try|catch|throw)\b/;

type Edit = { at: number; end: number; text: string };

const find = (text: string, pattern: string) => [...text.matchAll(new RegExp(pattern, 'g'))];
const only = (text: string, pattern: string) => {
  const found = find(text, pattern);
  return found.length === 1 ? found[0] : undefined;
};
const flat = (text: string) => text.replace(/\s+/g, '');
const end = (match: RegExpExecArray) => match.index + match[0].length;

// Blank comments and literals while keeping every offset.
function mask(text: string): string | undefined {
  if (/\\\r?\n|(?<!\w)(?:u8|[uUL])?R"|\d'\w/.test(text)) return;
  const code = text.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
    (found) => found.replace(/[^\r\n]/g, ' '),
  );
  // Macros and unknown headers could change the meaning of any name below.
  const rest = code.replace(includes, '');
  if (/["'\\#]|\/\*|\?\?|%:/.test(rest) || unsupported.test(rest)) return;
  return code;
}

// Const pointees plus a body without casts or calls prove that neither shared
// input is written. Returns the extent of the kernel definition.
function readOnlyKernel(code: string, name: string, args: string[], shared: string[], element: string) {
  const kernel = only(
    code,
    String.raw`\b__global__\s+void\s+${name}\s*\(([^()]*)\)\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)?)\}`,
  );
  if (!kernel || find(code, String.raw`\bvoid\s+${name}\s*\(`).length !== 1) return;
  const params = kernel[1]!.split(',').map((param) => param.trim());
  const pointer = new RegExp(
    String.raw`^(const\s+)?(${elementType})\s*\*\s*(?:__restrict(?:__)?\s+)?(\w+)$`,
  );
  const pointers = params.map((param) => pointer.exec(param));
  const inputs = shared.map((buffer) => pointers[args.indexOf(buffer)]);
  const outputs = pointers.filter((found) => found && !found[1]);
  const bounds = params.flatMap((param) => /^(?:const\s+)?int\s+(\w+)$/.exec(param)?.[1] ?? []);
  if (params.length !== 4 || args.length !== 4 || outputs.length !== 1 || bounds.length !== 1) return;
  if (!inputs.every((found) => found?.[1] && found[2] === element)) return;

  const body =
    /^\s*(?:const\s+)?int\s+(\w+)\s*=\s*blockIdx\.x\s*\*\s*blockDim\.x\s*\+\s*threadIdx\.x\s*;\s*if\s*\(\s*\1\s*<\s*(\w+)\s*\)([\s\S]*)$/.exec(
      kernel[2]!,
    );
  if (!body || body[2] !== bounds[0]) return;
  const index = body[1]!;
  const guarded = body[3]!
    .trim()
    .replace(/^\{([\s\S]*)\}$/, '$1')
    .trim();
  const assignment = new RegExp(String.raw`^${outputs[0]![3]}\s*\[\s*${index}\s*\]\s*=([^;={}]+);$`).exec(
    guarded,
  );
  if (!assignment) return;
  const allowed = String.raw`\b(?:${inputs[0]![3]}|${inputs[1]![3]})\s*\[\s*${index}\s*\]|\b(?:${index}|${bounds[0]}|\d+[uU]?)\b|<<|>>|[-+*&|^()\s]`;
  if (assignment[1]!.replace(new RegExp(allowed, 'g'), '')) return;
  return { at: kernel.index, end: end(kernel) };
}

function lifetime(code: string, wrap: string, name: string, bytes: string) {
  const declared = only(code, String.raw`\b(${elementType})\s*\*\s*${name}\s*(?:=\s*nullptr\s*)?;`);
  const allocated = only(
    code,
    String.raw`\b${wrap}\s*\(\s*cudaMalloc\s*\(\s*&\s*${name}\s*,\s*(${size})\s*\)\s*\)\s*;`,
  );
  const freed = only(code, String.raw`\b${wrap}\s*\(\s*cudaFree\s*\(\s*${name}\s*\)\s*\)\s*;`);
  if (!declared || !allocated || !freed || flat(allocated[1]!) !== bytes) return;
  return { element: declared[1]!, declared, allocated, freed };
}

// A statement is only removed when it has its whole line to itself.
function removal(text: string, statement: RegExpExecArray): Edit | undefined {
  const at = text.lastIndexOf('\n', statement.index) + 1;
  const newline = text.indexOf('\n', end(statement));
  const stop = newline < 0 ? text.length : newline + 1;
  if (text.slice(at, statement.index).trim() || text.slice(end(statement), stop).trim()) return;
  return { at, end: stop, text: '' };
}

function share(
  text: string,
  code: string,
  first: RegExpExecArray,
  second: RegExpExecArray,
): { source: string; rule: Rewrite } | undefined {
  const wrap = first[1]!;
  const keep = first[2]!;
  const drop = second[2]!;
  const host = flat(first[3]!);
  const bytes = flat(first[4]!);
  if (second[1] !== wrap || keep === drop || flat(second[3]!) !== host || flat(second[4]!) !== bytes)
    return;
  if (code.slice(end(first), second.index).trim()) return;

  // The error wrapper must do nothing at all when a call succeeds.
  const checker = String.raw`\bvoid\s+${wrap}\s*\(\s*cudaError_t\s+(\w+)\s*\)\s*\{\s*if\s*\(\s*\1\s*!=\s*cudaSuccess\s*\)\s*\{[^{}]*\}\s*\}`;
  if (!only(code, checker) || find(code, String.raw`\bvoid\s+${wrap}\s*\(`).length !== 1) return;

  const vector = /^(\w+)\.data\(\)$/.exec(host)?.[1];
  if (vector && !new RegExp(String.raw`\bstd::vector\s*<\s*${elementType}\s*>\s+${vector}\b`).test(code))
    return;

  const launch = find(code, String.raw`\b(\w+)\s*<<<[^;{}<>]*>>>\s*\(([^()<>;{}]*)\)\s*;`).find((found) => {
    const names = found[2]!.split(',').map((arg) => arg.trim());
    return names.includes(keep) && names.includes(drop);
  });
  const kept = lifetime(code, wrap, keep, bytes);
  const dropped = lifetime(code, wrap, drop, bytes);
  if (!launch || !kept || !dropped || kept.element !== dropped.element) return;

  const args = launch[2]!.split(',').map((arg) => arg.trim());
  const kernel = readOnlyKernel(code, launch[1]!, args, [keep, drop], kept.element);
  if (!kernel) return;

  // Outside the kernel each buffer is named exactly by its declaration,
  // allocation, upload, launch and free. No alias or later write can exist.
  const outside = code.slice(0, kernel.at) + ' '.repeat(kernel.end - kernel.at) + code.slice(kernel.end);
  if ([keep, drop].some((name) => find(outside, String.raw`\b${name}\b`).length !== 5)) return;

  const ordered = (buffer: NonNullable<ReturnType<typeof lifetime>>, copy: RegExpExecArray) =>
    buffer.declared.index < buffer.allocated.index &&
    buffer.allocated.index < copy.index &&
    copy.index < launch.index &&
    launch.index < buffer.freed.index;
  if (!ordered(kept, first) || !ordered(dropped, second)) return;
  const region = code.slice(
    Math.min(kept.declared.index, dropped.declared.index),
    Math.max(end(kept.freed), end(dropped.freed)),
  );
  if (control.test(region)) return;

  // From the first allocation to the second upload, only allocations and uploads
  // may run, so neither the host bytes nor their size can change.
  const setup = code.slice(Math.min(kept.allocated.index, dropped.allocated.index), end(second));
  const step = new RegExp(
    String.raw`^\s*${wrap}\s*\(\s*(?:cudaMalloc\s*\(\s*&\s*\w+\s*,[^,]*|cudaMemcpy\s*\(\s*\w+\s*,[^,]*,[^,]*,\s*cudaMemcpyHostToDevice\s*)\)\s*\)\s*$`,
  );
  if (
    /=|\+\+|--/.test(setup) ||
    !setup
      .split(';')
      .slice(0, -1)
      .every((line) => step.test(line))
  )
    return;

  const edits: Edit[] = [];
  for (const statement of [dropped.declared, dropped.allocated, second, dropped.freed]) {
    const edit = removal(text, statement);
    if (!edit) return;
    edits.push(edit);
  }
  const open = launch.index + launch[0].lastIndexOf('(');
  const at = open + code.slice(open).search(new RegExp(String.raw`\b${drop}\b`));
  edits.push({ at, end: at + drop.length, text: keep });
  let source = text;
  for (const edit of edits.sort((a, b) => b.at - a.at))
    source = source.slice(0, edit.at) + edit.text + source.slice(edit.end);

  return {
    source,
    rule: {
      id: 'cuda-buffer',
      strategy: 'cuda-buffer',
      title: 'Upload an identical immutable input once',
      line: text.slice(0, dropped.allocated.index).split('\n').length,
      reason: `${drop} receives the same host bytes as ${keep} and the kernel only reads both. Allocate and upload once, then pass ${keep} to both inputs.`,
    },
  };
}

export function cudaSavings(text: string): { source: string; rule: Rewrite } | undefined {
  if (text.length > 65_536 || !text.includes('cudaMemcpyHostToDevice')) return;
  const code = mask(text);
  if (!code) return;
  const uploads = find(code, upload);
  for (let n = 1; n < uploads.length; n++) {
    const found = share(text, code, uploads[n - 1]!, uploads[n]!);
    if (found) return found;
  }
  return;
}
