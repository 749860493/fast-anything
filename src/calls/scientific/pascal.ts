import type { PascalSite } from '../pascal.js';
import type { ProbeMode } from '../types.js';

const common = `
{$push}{$I-}
const fav4safe = 9007199254740991;
var
  fav4busy, fav4ok: boolean;
  fav4count, fav4bytes, fav4pos, fav4i, fav4len: longint;
  fav4buf, fav4row: ansistring;
  fav4input: text;
`;
const functions = `
procedure fav4number(x: int64; inputValue: boolean);
begin
  if not fav4ok then exit;
  if (x > fav4safe) or (x < -fav4safe) then begin
    if inputValue then fav4ok := false
    else fav4buf := fav4buf + '"' + SysUtils.IntToStr(x) + '"'
  end else fav4buf := fav4buf + SysUtils.IntToStr(x);
  if length(fav4buf)>33554432 then fav4ok := false
end;
procedure fav4save(limit: longint);
var f:text; path:ansistring; status:integer;
begin
  if fav4bytes+length(fav4buf)+2>limit then fav4ok:=false;
  if not fav4ok then exit;
  path:=SysUtils.GetEnvironmentVariable('FAST_ANYTHING_OUTPUT');
  assign(f,path);
  if SysUtils.FileExists(path) then append(f) else rewrite(f);
  if ioresult<>0 then begin fav4ok:=false; exit end;
  writeln(f,fav4buf);
  status:=ioresult;
  close(f);
  fav4ok:=(ioresult=0) and (status=0);
  if fav4ok then begin
    inc(fav4bytes,length(fav4buf)+2);
    inc(fav4count)
  end
end;
`;

const reader = `
procedure fav4open;
var f:file; path:ansistring; n:int64;
begin
  path:=SysUtils.GetEnvironmentVariable('FAST_ANYTHING_INPUT');
  assign(f,path);
  reset(f,1);
  if ioresult<>0 then halt(1);
  n:=filesize(f);
  close(f);
  if (ioresult<>0) or (n<=0) or (n>16777216) then halt(1);
  assign(fav4input,path);
  reset(fav4input);
  if ioresult<>0 then halt(1)
end;
procedure fav4expect(c:char);
begin
  if fav4pos>length(fav4row) then halt(1);
  if fav4row[fav4pos]<>c then halt(1);
  inc(fav4pos)
end;
function fav4extent:longint;
var at, n:longint;
begin
  fav4expect('[');
  n:=0;
  at:=fav4pos;
  while at<=length(fav4row) do begin
    if fav4row[at]=']' then begin
      if at<>fav4pos then inc(n);
      if n>300000 then halt(1);
      fav4extent:=n;
      exit
    end;
    if fav4row[at]=',' then inc(n);
    inc(at)
  end;
  halt(1)
end;
function fav4read(lo,hi:int64):int64;
var first,digits,status:longint; x:int64;
begin
  first:=fav4pos;
  if first>length(fav4row) then halt(1);
  if fav4row[first]='-' then inc(fav4pos);
  digits:=fav4pos;
  while fav4pos<=length(fav4row) do begin
    if not (fav4row[fav4pos] in ['0'..'9']) then break;
    inc(fav4pos)
  end;
  if (fav4pos=digits) or (fav4pos-digits>16) then halt(1);
  if (fav4pos>digits+1) and (fav4row[digits]='0') then halt(1);
  val(copy(fav4row,first,fav4pos-first),x,status);
  if status<>0 then halt(1);
  if (x<lo) or (x>hi) or (x< -fav4safe) or (x>fav4safe) then halt(1);
  fav4read:=x
end;
`;

function emit(site: PascalSite, names: string[], input: boolean) {
  return [
    `fav4buf:=fav4buf+'[';`,
    ...site.args.map(({ vector }, i) => {
      const x = names[i]!;
      return (
        (i ? "fav4buf:=fav4buf+',';\n" : '') +
        (vector
          ? `
if length(${x})>300000 then fav4ok:=false;
fav4buf:=fav4buf+'[';
for fav4i:=0 to high(${x}) do begin
  if not fav4ok then break;
  if fav4i>0 then fav4buf:=fav4buf+',';
  fav4number(${x}[fav4i],${input})
end;
fav4buf:=fav4buf+']';`
          : `fav4number(${x},${input});`)
      );
    }),
    "fav4buf:=fav4buf+']';",
  ].join('\n');
}

export function pascalProbe(text: string, site: PascalSite, mode: ProbeMode) {
  const name = site.binding.name;
  const args = site.args.map((a) => a.name);
  const local = args.map((_, i) => 'fav4a' + i);
  const run = (names: string[]) => `${site.result ? 'fav4value:=' : ''}${name}(${names.join(',')});`;
  const answer = (names: string[]) => `
fav4buf:=fav4buf+'"value":';
${site.result ? 'fav4number(fav4value,false);' : `fav4buf:=fav4buf+'null';`}
fav4buf:=fav4buf+',"after":';
${emit(site, names, false)}
fav4buf:=fav4buf+'}';`;
  const record = `
if (not fav4busy) and (fav4count<16) then begin
  fav4busy:=true;
  fav4ok:=true;
  fav4buf:='{"args":';
  ${emit(site, args, true)}
  if length(fav4buf)-8>2097152 then fav4ok:=false;
  ${run(args)}
  ${site.result ? name + ':=fav4value;' : ''}
  fav4buf:=fav4buf+',';
  ${answer(args)}
  fav4save(8388608);
  fav4busy:=false;
  exit
end;
`;
  const declarations = site.args
    .map(({ vector, type }, i) => `${local[i]}: ${vector ? 'array of ' : ''}${type};`)
    .join('\n');
  const read = site.args
    .map(({ vector, type }, i) => {
      const x = local[i]!;
      const element = `fav4read(low(${type}),high(${type}))`;
      return (
        (i ? "fav4expect(',');\n" : '') +
        (vector
          ? `
fav4len:=fav4extent;
setlength(${x},fav4len);
for fav4i:=0 to fav4len-1 do begin
  if fav4i>0 then fav4expect(',');
  ${x}[fav4i]:=${element}
end;
fav4expect(']');`
          : `${x}:=${element};`)
      );
    })
    .join('\n');
  const replay = `
if not fav4busy then begin
  fav4busy:=true;
  fav4open;
  while not eof(fav4input) do begin
    readln(fav4input,fav4row);
    if (ioresult<>0) or (length(fav4row)>2097152) or (fav4count>=48) then halt(1);
    fav4pos:=1;
    fav4expect('[');
    ${read}
    fav4expect(']');
    if fav4pos<>length(fav4row)+1 then halt(1);
    ${run(local)}
    fav4ok:=true;
    fav4buf:='{';
    ${answer(local)}
    fav4save(33554432);
    if not fav4ok then halt(1)
  end;
  close(fav4input);
  if fav4count=0 then halt(1);
  halt(0)
end;
`;
  const helpers =
    common +
    (site.result ? 'fav4value: ' + site.result + ';\n' : '') +
    (mode === 'replay' ? declarations : '') +
    functions +
    (mode === 'replay' ? reader : '') +
    '{$pop}\n';
  const [offset, uses] = site.uses;
  return (
    text.slice(0, offset) +
    uses +
    text.slice(offset, site.start) +
    helpers +
    text.slice(site.start, site.body) +
    (mode === 'record' ? record : replay) +
    text.slice(site.body)
  );
}
