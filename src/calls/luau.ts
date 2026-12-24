import type { Adapter, Inline, ProbeMode, Shape } from './types.js';
import type { Site } from './scripting/source.js';
import { declarations, tokens, type Token } from './dynamic/source.js';
import { luauReadJson, luauWriteJson } from './dynamic/lua.js';

function typedSite(ts: Token[], i: number, name: string): Site | undefined {
  const names: string[] = [],
    parameters: Shape[] = [];
  let pos = i + 2;
  const next = () => ts[pos]?.value;
  const eat = (s: string) => {
    if (next() !== s) return false;
    pos++;
    return true;
  };
  const annotation = () => {
    if (!eat(':')) return 'json';
    const list = eat('{');
    const type = next();
    if (!type || !['any', 'unknown', 'number', 'string', 'boolean'].includes(type)) return;
    pos++;
    if (list && !eat('}')) return;
    if (type === 'number') return list ? 'ints' : 'int';
    if (type === 'string') return list ? 'strings' : 'string';
    if (type === 'boolean' && !list) return 'bool';
    return 'json';
  };
  if (!eat('(')) return;
  if (next() !== ')')
    for (;;) {
      const arg = next();
      if (!arg || !/^[a-z_]\w*$/i.test(arg) || names.includes(arg) || arg === name || names.length === 32)
        return;
      pos++;
      const type = annotation();
      if (!type) return;
      names.push(arg);
      parameters.push(type);
      if (!eat(',')) break;
    }
  if (!eat(')') || !annotation() || ['?', '|', '&'].includes(next() ?? '')) return;
  const signature = ts
    .slice(i + 1, pos)
    .map((t) => t.value)
    .join('');
  return { names, entry: ts[pos - 1]!.end, binding: { name, line: ts[i]!.line, signature, parameters } };
}

function sites(text: string) {
  if (text.length > 2000000 || /__fa_probe_|\x60|\r(?!\n)/.test(text)) return [];
  const ts = tokens(text, 'lua');
  const assigned = new Set<string>();
  for (const [i, t] of ts.entries()) {
    if (['_G', '_ENV', 'getfenv', 'setfenv', 'pcall', 'xpcall', 'coroutine'].includes(t.value)) return [];
    if (t.value === 'local' && ts[i + 1]?.value !== 'function') {
      for (let j = i + 1; j < ts.length; j += 2) {
        assigned.add(ts[j]!.value);
        if (ts[j + 1]?.value !== ',') break;
      }
    }
    if (t.value === '=')
      for (let j = i - 1; j >= 0; j -= 2) {
        assigned.add(ts[j]!.value);
        if (ts[j - 1]?.value !== ',') break;
      }
  }
  return declarations<Site>(ts, 'function', (i, name) =>
    assigned.has(name) ? undefined : typedSite(ts, i, name),
  );
}

// The CLI has no file or environment API. Encode every byte as a fixed-width
// escape inside one quoted literal. No payload character can end the string.
function literal(payload: string) {
  return (
    '"' + Array.from(Buffer.from(payload, 'utf8'), (n) => '\\' + String(n).padStart(3, '0')).join('') + '"'
  );
}

function emit(site: Site, mode: ProbeMode, inline: Inline) {
  const record = mode === 'record',
    n = site.names.length;
  return `
  if not __fa_probe_state.busy${record ? ' and __fa_probe_state.count < 16' : ''} then
    local __fa_probe_call = ${site.binding.name}
    ${record ? 'local __fa_probe_args = {' + site.names.join(',') + '}' : ''}
    local string, table, utf8 = _G.string, _G.table, _G.utf8
    local type, next, getmetatable, tonumber = _G.type, _G.next, _G.getmetatable, _G.tonumber
    local error, print = _G.error, _G.print
    local function __fa_probe_write(row)
      __fa_probe_state.bytes += #row + 1
      if __fa_probe_state.bytes > ${record ? 8388608 : 33554432} then
        ${record ? '__fa_probe_state.count = 16; return' : 'error("Oversized call output",0)'}
      end
      print("${inline.prefix}"..row)
      __fa_probe_state.count += 1
    end
    ${luauWriteJson}
    ${
      record
        ? `
    local before = #__fa_probe_args == ${n} and __fa_probe_encode(__fa_probe_args,true)
    if before and #before <= 2097152 then
      __fa_probe_state.busy = true
      local results = table.pack(__fa_probe_call(table.unpack(__fa_probe_args,1,${n})))
      __fa_probe_state.busy = false
      if results.n <= 1 then
        local value = __fa_probe_encode(results[1],false)
        local after = __fa_probe_encode(__fa_probe_args,false)
        if value and after then
          __fa_probe_write('{"args":'..before..',"after":'..after..',"value":'..value..'}')
        end
      end
      return table.unpack(results,1,results.n)
    end`
        : `
    __fa_probe_state.busy = true
    ${luauReadJson}
    local payload = ${literal(inline.payload!)}
    for line in payload:gmatch("([^\\n]*)\\n") do
      local args = __fa_probe_read((line:gsub("\\r$","")))
      if #args ~= ${n} then __fa_probe_invalid() end
      local results = table.pack(__fa_probe_call(table.unpack(args,1,${n})))
      if results.n > 1 then __fa_probe_invalid() end
      local value = __fa_probe_encode(results[1],false)
      local after = __fa_probe_encode(args,false)
      if not value or not after then __fa_probe_invalid() end
      __fa_probe_write('{"after":'..after..',"value":'..value..'}')
    end
    error(__fa_probe_state,0)`
    }
  end`;
}

export const luau: Adapter = {
  languages: ['luau'],
  inline: true,
  discover(text) {
    return sites(text).map((s) => s.binding);
  },
  instrument(text, _file, target, mode, inline) {
    if (!inline || !/^FA_[a-fA-F0-9]{24}_$/.test(inline.prefix)) return;
    if (
      mode === 'replay' &&
      (!inline.payload?.endsWith('\n') || Buffer.byteLength(inline.payload) > 256 * 1024)
    )
      return;
    const site = sites(text).find(
      ({ binding: b }) =>
        b.name === target.name &&
        b.line === target.line &&
        b.signature === target.signature &&
        b.parameters.join() === target.parameters.join(),
    );
    if (!site) return;
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    const prelude = 'local __fa_probe_state = {bytes=0,count=0,busy=false}' + nl;
    const body =
      text.slice(0, site.entry) +
      emit(site, mode, inline).replaceAll('\n', nl) +
      nl +
      text.slice(site.entry);
    if (mode === 'record') return prelude + body;
    // Unwind only our private sentinel. The original CLI has no os.exit,
    // and application failures must still produce an unsuccessful run.
    return (
      prelude +
      'local function __fa_probe_main(...)' +
      nl +
      body +
      nl +
      [
        'end',
        'local __fa_probe_ok, __fa_probe_result = pcall(__fa_probe_main,...)',
        'if __fa_probe_ok or __fa_probe_result ~= __fa_probe_state then error("Call replay failed",0) end',
      ].join(nl) +
      nl
    );
  },
};
