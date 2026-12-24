import { systemAdapter, type Site } from './systems/source.js';

const common = `
private bool fav4busy;
private size_t fav4count, fav4bytes;
private enum long fav4safe = 9007199254740991L;
private void fav4number(ref string buf, long n, bool input) {
    import std.conv : to;
    if (n < -fav4safe || n > fav4safe) {
        if(input) throw new Exception("wide input");
        buf ~= '"' ~ to!string(n) ~ '"';
    } else buf ~= to!string(n);
    if(buf.length>33554432) throw new Exception("too large");
}

private void fav4vector(T)(ref string buf, T[] data, bool input) {
    if(data.ptr is null) { buf ~= "null"; return; }
    if(data.length>300000) throw new Exception("too large");
    buf ~= '[';
    foreach(i,n;data) {
        if(i) buf ~= ',';
        fav4number(buf,n,input);
    }
    buf ~= ']';
}
private void fav4save(string buf, size_t limit) {
    import std.file : append;
    import std.process : environment;
    if(fav4bytes+buf.length+1>limit) throw new Exception("too large");
    append(environment["FAST_ANYTHING_OUTPUT"],buf~"\\n");
    fav4bytes+=buf.length+1;
    fav4count++;
}
`;

const reader = `
private struct Fav4Reader {
    string rest;
    void expect(char c) {
        if(!rest.length || rest[0]!=c) throw new Exception("malformed call");
        rest=rest[1..$];
    }
    T number(T)() {
        import std.conv : to;
        size_t first=rest.length && rest[0]=='-' ? 1:0;
        size_t i=first;
        while(i<rest.length && rest[i]>='0' && rest[i]<='9') i++;
        if(i==first || i-first>16 || (i-first>1 && rest[first]=='0')) throw new Exception("bad integer");
        long n=to!long(rest[0..i]);
        if(n < -fav4safe || n > fav4safe || n<T.min || n>T.max) throw new Exception("out of range");
        rest=rest[i..$];
        return cast(T)n;
    }
    T[] vector(T)() {
        if(rest.length>=4 && rest[0..4]=="null") { rest=rest[4..$]; return null; }
        expect('[');
        T[] items=(new T[1])[0..0];
        if(rest.length && rest[0]!=']') {
            for(;;) {
                if(items.length>=300000) throw new Exception("too large");
                items ~= number!T();
                if(!rest.length || rest[0]!=',') break;
                expect(',');
            }
        }
        expect(']');
        return items;
    }
}
`;

function values(site: Site, names: string[], input: boolean) {
  return [
    `fav4buf ~= '[';`,
    ...site.args.map(
      (a, i) =>
        (i ? "fav4buf ~= ',';\n" : '') +
        `${a.vector ? 'fav4vector' : 'fav4number'}(fav4buf,${names[i]},${input});`,
    ),
    "fav4buf ~= ']';",
  ].join('\n');
}

export const d = systemAdapter('d', (text, site, mode) => {
  const names = site.args.map((a) => a.name);
  const local = names.map((_, i) => 'fav4a' + i);
  const run = (args: string[]) =>
    `${site.result ? 'auto fav4value = ' : ''}${site.binding.name}(${args.join(',')});`;
  const answer = (args: string[]) => String.raw`
     fav4buf ~= "\"value\":";
     ${site.result ? 'fav4number(fav4buf,fav4value,false);' : 'fav4buf ~= "null";'}
     fav4buf ~= ",\"after\":";
     ${values(site, args, false)}
     fav4buf ~= '}';
`;
  const record = String.raw`
 if(!__ctfe && !fav4busy && fav4count<16) {
    fav4busy=true;
    scope(exit) fav4busy=false;
    string fav4buf="{\"args\":";
    bool fav4ok=true;
    try {
       ${values(site, names, true)}
       fav4ok=fav4buf.length-8<=2097152;
    } catch (Exception) { fav4ok=false; }
    ${run(names)}
    if(fav4ok) {
       try {
         fav4buf ~= ',';
         ${answer(names)}
         fav4save(fav4buf,8388608);
       } catch (Exception) {}
    }
    ${site.result ? 'return fav4value;' : 'return;'}
 }
`;
  const read = site.args
    .map(
      (a, i) =>
        (i ? "fav4reader.expect(',');\n" : '') +
        `auto ${local[i]}=fav4reader.${a.vector ? 'vector' : 'number'}!${a.type}();`,
    )
    .join('\n');
  const replay = `
 if(!__ctfe && !fav4busy) {
    static import core.stdc.stdlib;
    static import std.process;
    static import std.file;
    static import std.string;
    fav4busy=true;
    try {
       auto fav4path=std.process.environment["FAST_ANYTHING_INPUT"];
       if(std.file.getSize(fav4path)>16777216) core.stdc.stdlib.exit(1);
       foreach(fav4row;std.string.splitLines(std.file.readText(fav4path))) {
           if(fav4count>=48 || fav4row.length>2097152) core.stdc.stdlib.exit(1);
           auto fav4reader=Fav4Reader(fav4row);
           fav4reader.expect('[');
           ${read}
           fav4reader.expect(']');
           if(fav4reader.rest.length) core.stdc.stdlib.exit(1);
           ${run(local)}
           string fav4buf="{";
           ${answer(local)}
           fav4save(fav4buf,33554432);
       }
    } catch(Exception) { core.stdc.stdlib.exit(1); }
    core.stdc.stdlib.exit(fav4count ? 0 : 1);
 }
`;
  return (
    text.slice(0, site.body) +
    (mode === 'record' ? record : replay) +
    text.slice(site.body) +
    common +
    (mode === 'replay' ? reader : '')
  );
});
