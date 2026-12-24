import type { FunctionSite } from '../native.js';
import type { ProbeMode } from '../types.js';

const common = String.raw`
const faV4Probe = struct {
    const z = @import("std");
    const safe: i128 = 9007199254740991;
    var active: u8 = 0;
    var context: ?z.process.Init = null;
    fn setup(init: z.process.Init) void {
        context = init;
    }
    fn enter() bool {
        return @cmpxchgStrong(u8, &active, 0, 1, .acq_rel, .acquire) == null;
    }
    fn leave() void {
        @atomicStore(u8, &active, 0, .release);
    }
    const Out = struct {
        buf: []u8,
        pos: usize = 0,
        input: bool = false,
        fn put(self: *Out, s: []const u8) !void {
            if (s.len > self.buf.len-self.pos) return error.TooLarge;
            @memcpy(self.buf[self.pos..][0..s.len],s);
            self.pos += s.len;
        }
        fn number(self: *Out, n: i128) !void {
            const wide = n < -safe or n > safe;
            if (wide and self.input) return error.Wide;
            var text: [44]u8 = undefined;
            if (wide) try self.put("\"");
            try self.put(try z.fmt.bufPrint(&text,"{d}",.{n}));
            if (wide) try self.put("\"");
        }
        fn vector(self: *Out, data: anytype) !void {
            if (data.len>300000) return error.TooLarge;
            try self.put("[");
            for (data,0..) |item,i| {
                if (i>0) try self.put(",");
                try self.number(item);
            }
            try self.put("]");
        }
        fn save(self: *Out, limit: u64) !void {
            const init=context orelse return error.NoContext;
            const path=init.environ_map.get("FAST_ANYTHING_OUTPUT") orelse return error.NoPath;
            const file=try z.Io.Dir.createFileAbsolute(init.io,path,.{.truncate=false,.read=true});
            defer file.close(init.io);
            const end=try file.length(init.io);
            if(end>limit or self.pos>limit-end) return error.TooLarge;
            try file.writePositionalAll(init.io,self.buf[0..self.pos],end);
        }
    };
`;

const reader = String.raw`
    const Reader = struct {
        rest: []const u8,
        fn expect(self: *Reader, byte: u8) !void {
            if (self.rest.len==0 or self.rest[0]!=byte) return error.Malformed;
            self.rest=self.rest[1..];
        }
        fn number(self: *Reader, comptime T:type) !T {
            if (self.rest.len==0) return error.Malformed;
            const first_digit:usize = @intFromBool(self.rest[0]=='-');
            var i=first_digit;
            while (i<self.rest.len and self.rest[i]>='0' and self.rest[i]<='9') i+=1;
            if (i==first_digit or i>21 or (i>first_digit+1 and self.rest[first_digit]=='0')) return error.Malformed;
            const n=try z.fmt.parseInt(T,self.rest[0..i],10);
            if (@as(i128,n) < -safe or @as(i128,n) > safe) return error.Wide;
            self.rest=self.rest[i..];
            return n;
        }
        fn vector(self: *Reader, comptime T:type) ![]T {
            try self.expect('[');
            var count:usize = 0;
            for (self.rest,0..) |ch,i| {
                if(ch==']') {
                    if(i!=0) count+=1;
                    break;
                }
                if(ch==',') count+=1;
            } else return error.Malformed;
            if (count>300000) return error.TooLarge;
            const a=try z.heap.page_allocator.alloc(T,count);
            errdefer z.heap.page_allocator.free(a);
            for (a,0..) |*item,i| {
                if (i!=0) try self.expect(',');
                item.*=try self.number(T);
            }
            try self.expect(']');
            return a;
        }
    };
    fn start() void {
        if (!enter()) return;
        replay() catch z.process.exit(1);
        z.process.exit(0);
    }
    fn replay() !void {
        const init=context orelse return error.NoContext;
        const path=init.environ_map.get("FAST_ANYTHING_INPUT") orelse return error.NoPath;
        const file=try z.Io.Dir.openFileAbsolute(init.io,path,.{});
        defer file.close(init.io);
        const size=try file.length(init.io);
        if (size==0 or size>16<<20) return error.Malformed;
        const data=try z.heap.page_allocator.alloc(u8,@intCast(size));
        defer z.heap.page_allocator.free(data);
        if (try file.readPositionalAll(init.io,data,0)!=data.len) return error.Malformed;
        const buf=try z.heap.page_allocator.alloc(u8,32<<20);
        defer z.heap.page_allocator.free(buf);
        var lines=z.mem.splitScalar(u8,data[0..data.len-@as(usize,@intFromBool(data[data.len-1]=='\n'))],'\n');
        var count:usize=0;
        while(lines.next()) |row| {
            count+=1;
            const line=if (row.len>0 and row[row.len-1]=='\r') row[0..row.len-1] else row;
            if (count>48 or line.len==0 or line.len>2<<20) return error.Malformed;
            try run(line,buf);
        }
    }
`;

// Zig rejects a local binding shadowing a file-level declaration, including
// common application names such as n, data, count and run. Give our helper
// bindings a reserved prefix. Preserve string literals and the target name.
const helperNames = new Set([
  'z',
  'safe',
  'active',
  'context',
  'init',
  'enter',
  'Out',
  'buf',
  'self',
  's',
  'n',
  'wide',
  'text',
  'data',
  'item',
  'i',
  'limit',
  'path',
  'file',
  'end',
  'Reader',
  'byte',
  'T',
  'first_digit',
  'count',
  'ch',
  'a',
  'replay',
  'size',
  'lines',
  'row',
  'line',
  'run',
  'r',
  'begin',
]);
function qualify(template: string) {
  return template.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\w+\b/g, (word) =>
    helperNames.has(word) ? 'faV4_' + word : word,
  );
}

export function zigProbe(site: FunctionSite, mode: ProbeMode) {
  const args = site.args.map((_, i) => 'faV4arg' + i);
  const names = args.join(',');
  const parameters = site.args.map(({ type }, i) => args[i] + ': ' + type).join(',');
  const result = site.results[0] ?? 'void';
  const write = (type: string, name: string) =>
    type === 'void'
      ? 'try faV4out.put("null");'
      : `try faV4out.${type.startsWith('[') ? 'vector' : 'number'}(${name});`;
  const list = [
    'try faV4out.put("[");',
    ...site.args.map(({ type }, i) => (i ? 'try faV4out.put(",");\n' : '') + write(type, args[i]!)),
    'try faV4out.put("]");',
  ].join('\n');
  const end = String.raw`
        try faV4out.put("\"value\":");
        ${write(result, 'faV4value')}
        try faV4out.put(",\"after\":");
        ${list}
        try faV4out.put("}\n");
`;
  let edit: [number, number, string];
  let runtime = common;
  if (mode === 'record') {
    const original = `faV4Original(${names})`;
    const wrapper =
      `fn ${site.name.value}` +
      qualify(`(${parameters}) ${result} {
        if (@inComptime() or !faV4Probe.enter()) return ${original};
        defer faV4Probe.leave();
        if (faV4Probe.count>=16) return ${original};
        var faV4out=faV4Probe.before(${names}) catch return ${original};
        defer faV4Probe.z.heap.page_allocator.free(faV4out.buf);
        const faV4value=${original};
        faV4Probe.after(&faV4out,faV4value${names ? ',' + names : ''}) catch {};
        return faV4value;
    }
    fn faV4Original`);
    edit = [site.start, site.name.end, wrapper];
    runtime += String.raw`
    var count: usize = 0;
    fn before(${parameters}) !Out {
        const buf=try z.heap.page_allocator.alloc(u8,8<<20);
        errdefer z.heap.page_allocator.free(buf);
        var faV4out=Out{.buf=buf,.input=true};
        try faV4out.put("{\"args\":");
        const begin=faV4out.pos;
        ${list}
        if(faV4out.pos-begin>2<<20) return error.TooLarge;
        faV4out.input=false;
        try faV4out.put(",");
        return faV4out;
    }
    fn after(faV4out:*Out,faV4value:${result}${parameters ? ',' + parameters : ''}) !void {
        ${result === 'void' ? '_ = faV4value;' : ''}
        ${end}
        try faV4out.save(8<<20);
        count+=1;
    }
`;
  } else {
    edit = [site.body, site.body, '\nif (!@inComptime()) faV4Probe.start();\n'];
    const read = site.args
      .map(({ type, length }, i) => {
        const name = args[i]!;
        const comma = i ? "try r.expect(',');\n" : '';
        if (!type.startsWith('[')) return comma + `const ${name}=try r.number(${type});`;
        const element = type.split(']').at(-1)!.replace('const ', '');
        const buf = name + 'Buf';
        return (
          comma +
          `const ${buf}=try r.vector(${element});
        defer z.heap.page_allocator.free(${buf});
        ${length === undefined ? '' : `if (${buf}.len!=${length}) return error.Malformed;`}
        const ${name}=${buf}${length === undefined ? '' : `[0..${length}].*`};`
        );
      })
      .join('\n');
    runtime +=
      reader +
      String.raw`
    fn run(line:[]const u8,buf:[]u8) !void {
        var r=Reader{.rest=line};
        try r.expect('[');
        ${read}
        try r.expect(']');
        if (r.rest.len!=0) return error.Malformed;
        ${result === 'void' ? '' : 'const faV4value='}faV4Target(${names});
        var faV4out=Out{.buf=buf};
        try faV4out.put("{");
        ${end}
        try faV4out.save(32<<20);
    }
`;
  }
  return {
    edit,
    runtime:
      (mode === 'replay' ? 'const faV4Target = ' + site.name.value + ';\n' : '') + qualify(runtime) + '};',
  };
}
