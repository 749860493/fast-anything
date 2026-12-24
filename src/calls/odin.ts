import { systemAdapter, type Site } from './systems/source.js';

const imports = `import fav4os "core:os"
import fav4str "core:strings"
import fav4fmt "core:fmt"
`;
const common = String.raw`
fav4busy: bool
fav4count: int
fav4bytes: int
Fav4Out :: struct {
    buf: fav4str.Builder,
    bad: bool,
}
fav4put :: proc(out: ^Fav4Out, s: string) {
    if !out.bad { fav4str.write_string(&out.buf,s) }
}
fav4number :: proc(out: ^Fav4Out, n: i64, input: bool) {
    if out.bad { return }
    wide := n < -9007199254740991 || n > 9007199254740991
    if wide && input { out.bad = true; return }
    if wide { fav4put(out,"\"") }
    fav4fmt.sbprint(&out.buf,n)
    if wide { fav4put(out,"\"") }
    if fav4str.builder_len(out.buf) > 33554432 { out.bad = true }
}
fav4save :: proc(out: ^Fav4Out, limit: int) -> bool {
    fav4put(out,"\n")
    row := fav4str.to_string(out.buf)
    if out.bad || fav4bytes+len(row)>limit { return false }
    path := fav4os.get_env("FAST_ANYTHING_OUTPUT",context.allocator)
    defer delete(path)
    f, err := fav4os.open(path,{.Write,.Append,.Create})
    if err != nil { return false }
    n, write_err := fav4os.write_string(f,row)
    close_err := fav4os.close(f)
    if n!=len(row) || write_err!=nil || close_err!=nil { return false }
    fav4bytes+=n
    fav4count+=1
    return true
}
`;

const reader = `
fav4expect :: proc(s: ^string, c: u8) {
    if len(s^)==0 || s^[0]!=c { fav4os.exit(1) }
    s^ = s^[1:]
}
fav4read :: proc(s: ^string, narrow: bool) -> i64 {
    neg := len(s^)>0 && s^[0]=='-'
    if neg { s^ = s^[1:] }
    n:i64
    i:=0
    for i<len(s^) && s^[i]>='0' && s^[i]<='9' {
        if i>=16 { fav4os.exit(1) }
        n = n*10 + i64(s^[i]-'0')
        i+=1
    }
    if i==0 || (i>1 && s^[0]=='0') || n>9007199254740991 { fav4os.exit(1) }
    if neg { n = -n }
    if narrow && (n < -2147483648 || n > 2147483647) { fav4os.exit(1) }
    s^ = s^[i:]
    return n
}
`;

function emit(site: Site, names: string[], input: boolean) {
  const put = (x: string) => `fav4number(&fav4out,i64(${x}),${input})`;
  const entries = site.args.map(({ vector }, i) => {
    const x = names[i]!;
    return (
      (i ? 'fav4put(&fav4out,",")\n' : '') +
      (vector
        ? `
if len(${x})>300000 {
    fav4out.bad=true
} else {
    fav4put(&fav4out,"[")
    for fav4n,fav4i in ${x} {
        if fav4i>0 { fav4put(&fav4out,",") }
        ${put('fav4n')}
    }
    fav4put(&fav4out,"]")
}`
        : put(x))
    );
  });
  if (input)
    return [String.raw`fav4put(&fav4out,"{\"args\":[")`, ...entries, 'fav4put(&fav4out,"]")'].join('\n');
  return [
    String.raw`fav4put(&fav4out,"\"value\":")`,
    site.result ? put('fav4value') : 'fav4put(&fav4out,"null")',
    String.raw`fav4put(&fav4out,",\"after\":[")`,
    ...entries,
    'fav4put(&fav4out,"]}")',
  ].join('\n');
}

export const odin = systemAdapter('odin', (text, site, mode) => {
  const names = site.args.map((a) => a.name);
  const local = names.map((_, i) => 'fav4a' + i);
  const run = (args: string[]) =>
    `${site.result ? 'fav4value := ' : ''}${site.binding.name}(${args.join(',')})`;
  const output = `fav4out := Fav4Out{buf=fav4str.builder_make()}
    defer fav4str.builder_destroy(&fav4out.buf)`;
  const record = `
if !fav4busy && fav4count<16 {
    fav4busy=true
    defer fav4busy=false
    ${output}
    ${emit(site, names, true)}
    if fav4str.builder_len(fav4out.buf)-8>2097152 { fav4out.bad=true }
    ${run(names)}
    fav4put(&fav4out,",")
    ${emit(site, names, false)}
    _ = fav4save(&fav4out,8388608)
    return ${site.result ? 'fav4value' : ''}
}
`;
  const read = site.args
    .map(({ vector, type }, i) => {
      const x = local[i]!,
        value = `${type}(fav4read(&fav4row,size_of(${type})==4))`;
      return (
        (i ? "fav4expect(&fav4row,',')\n" : '') +
        (vector
          ? `
${x}buf := make([dynamic]${type},0,1)
defer delete(${x}buf)
fav4expect(&fav4row,'[')
if len(fav4row)>0 && fav4row[0]!=']' {
    for {
        if len(${x}buf)>=300000 { fav4os.exit(1) }
        append(&${x}buf,${value})
        if len(fav4row)==0 || fav4row[0]!=',' { break }
        fav4row=fav4row[1:]
    }
}
fav4expect(&fav4row,']')
${x} := ${x}buf[:]`
          : `${x} := ${value}`)
      );
    })
    .join('\n');
  const replay = `
if !fav4busy {
    fav4busy=true
    fav4path := fav4os.get_env("FAST_ANYTHING_INPUT",context.allocator)
    fav4file,fav4err := fav4os.open(fav4path)
    if fav4err!=nil { fav4os.exit(1) }
    fav4size,fav4stat := fav4os.file_size(fav4file)
    if fav4stat!=nil || fav4size<=0 || fav4size>16777216 { fav4os.exit(1) }
    fav4data,fav4readerr := fav4os.read_entire_file(fav4file,context.allocator)
    _ = fav4os.close(fav4file)
    if fav4readerr!=nil || i64(len(fav4data))!=fav4size { fav4os.exit(1) }
    fav4rest:=string(fav4data)
    for len(fav4rest)>0 {
        fav4row,fav4found := fav4str.split_lines_iterator(&fav4rest)
        if !fav4found || len(fav4row)>2097152 || fav4count>=48 { fav4os.exit(1) }
        fav4expect(&fav4row,'[')
        ${read}
        fav4expect(&fav4row,']')
        if len(fav4row)!=0 { fav4os.exit(1) }
        ${run(local)}
        ${output}
        fav4put(&fav4out,"{")
        ${emit(site, local, false)}
        if !fav4save(&fav4out,33554432) { fav4os.exit(1) }
    }
    fav4os.exit(0)
}
`;
  return (
    text.slice(0, site.prefix) +
    imports +
    text.slice(site.prefix, site.body) +
    (mode === 'record' ? record : replay) +
    text.slice(site.body) +
    common +
    (mode === 'replay' ? reader : '')
  );
});
