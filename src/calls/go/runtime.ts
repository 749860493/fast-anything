import type { FunctionSite } from '../native.js';
import type { ProbeMode } from '../types.js';

// Additional imports have private aliases. Go permits importing an already
// used package under another alias, including in an existing import block.
export function imports(mode: ProbeMode) {
  const paths = [
    'encoding/json',
    'fmt',
    'math',
    'os',
    'reflect',
    'sort',
    'strconv',
    'time',
    'unicode/utf8',
    ...(mode === 'record' ? ['sync'] : ['bufio', 'io', 'sync/atomic', 'unsafe']),
  ];
  return (
    '\nimport (\n' +
    paths.map((path) => '_faV4' + path.split('/').at(-1) + ' "' + path + '"').join('\n') +
    '\n)'
  );
}

// encoding/json alone would turn []byte into base64, replace non-UTF8
// strings, and emit uint64 values that a JS reader cannot represent.
const encode = String.raw`
// An error result is written as its message.
type _faV4Failure struct{ Error string }
func _faV4Fail(err error) interface{} {
    if err==nil { return nil }
    return _faV4Failure{err.Error()}
}

var _faV4Time = _faV4reflect.TypeOf(_faV4time.Time{})

func _faV4Encode(x interface{}, input bool) []byte {
    buf := make([]byte,0,64)
    if !_faV4Put(&buf,_faV4reflect.ValueOf(x),input,0,map[uintptr]bool{}) { return nil }
    return buf
}

// Arguments that share a pointer, a map or a slice cannot be told apart once
// written, so they are not recorded. A result may share; only a loop stops it.
func _faV4Hold(p uintptr, input bool, seen map[uintptr]bool) bool {
    if seen[p] { return false }
    seen[p] = true
    return true
}

func _faV4Put(buf *[]byte, x _faV4reflect.Value, input bool, depth int, seen map[uintptr]bool) bool {
    const safe = 9007199254740991
    limit := 32<<20
    if input { limit = 2<<20 }
    if depth > 48 { return false }
    if x.Kind() == _faV4reflect.Interface {
        // Only the probe's own list of arguments holds values of any type.
        if !x.IsNil() && depth > 1 { return false }
        x = x.Elem()
    }
    var number string
    var wide bool
    switch x.Kind() {
    case _faV4reflect.Invalid:
        *buf = append(*buf,"null"...)
    case _faV4reflect.Ptr:
        if x.IsNil() {
            *buf = append(*buf,"null"...)
            break
        }
        if x.Type().Elem().Size() > 0 {
            p := x.Pointer()
            if !_faV4Hold(p,input,seen) { return false }
            if !input { defer delete(seen,p) }
        }
        if !_faV4Put(buf,x.Elem(),input,depth+1,seen) { return false }
    case _faV4reflect.Map:
        if x.IsNil() {
            *buf = append(*buf,"null"...)
            break
        }
        if x.Len() > 300000 { return false }
        p := x.Pointer()
        if !_faV4Hold(p,input,seen) { return false }
        if !input { defer delete(seen,p) }
        // Go visits a map in no fixed order: the pairs are written sorted by key.
        rows := make([][2][]byte,0,x.Len())
        for _,key := range x.MapKeys() {
            var k,v []byte
            if !_faV4Put(&k,key,input,depth+1,seen) || !_faV4Put(&v,x.MapIndex(key),input,depth+1,seen) { return false }
            rows = append(rows,[2][]byte{k,v})
        }
        _faV4sort.Slice(rows,func(a,b int) bool { return string(rows[a][0]) < string(rows[b][0]) })
        *buf = append(*buf,'[')
        for i,row := range rows {
            if i>0 { *buf = append(*buf,',') }
            *buf = append(*buf,'[')
            *buf = append(*buf,row[0]...)
            *buf = append(*buf,',')
            *buf = append(*buf,row[1]...)
            *buf = append(*buf,']')
        }
        *buf = append(*buf,']')
    case _faV4reflect.Struct:
        if x.Type() == _faV4Time {
            if !x.CanInterface() { return false }
            b,err := x.Interface().(_faV4time.Time).MarshalJSON()
            if err!=nil { return false }
            *buf = append(*buf,b...)
            break
        }
        *buf = append(*buf,'{')
        first := true
        for i:=0; i<x.NumField(); i++ {
            name := x.Type().Field(i).Name
            if name == "_" { continue }
            if !first { *buf = append(*buf,',') }
            first = false
            b,err := _faV4json.Marshal(name)
            if err!=nil { return false }
            *buf = append(*buf,b...)
            *buf = append(*buf,':')
            if !_faV4Put(buf,x.Field(i),input,depth+1,seen) { return false }
        }
        *buf = append(*buf,'}')
    case _faV4reflect.Slice, _faV4reflect.Array:
        if x.Kind() == _faV4reflect.Slice && x.IsNil() {
            *buf = append(*buf,"null"...)
            break
        }
        if x.Len() > 300000 { return false }
        if x.Kind() == _faV4reflect.Slice && depth > 1 && x.Cap() > 0 && x.Type().Elem().Size() > 0 {
            p := x.Pointer()
            if !_faV4Hold(p,input,seen) { return false }
            if !input { defer delete(seen,p) }
        }
        *buf = append(*buf,'[')
        for i:=0; i<x.Len(); i++ {
            if i>0 { *buf = append(*buf,',') }
            if !_faV4Put(buf,x.Index(i),input,depth+1,seen) { return false }
        }
        *buf = append(*buf,']')
    case _faV4reflect.Bool:
        *buf = _faV4strconv.AppendBool(*buf,x.Bool())
    case _faV4reflect.String:
        s := x.String()
        if len(s)>limit || !_faV4utf8.ValidString(s) { return false }
        b,err := _faV4json.Marshal(s)
        if err!=nil { return false }
        *buf = append(*buf,b...)
    case _faV4reflect.Int, _faV4reflect.Int8, _faV4reflect.Int16, _faV4reflect.Int32, _faV4reflect.Int64:
        n := x.Int()
        number,wide = _faV4strconv.FormatInt(n,10), n < -safe || n > safe
    case _faV4reflect.Uint, _faV4reflect.Uint8, _faV4reflect.Uint16, _faV4reflect.Uint32, _faV4reflect.Uint64:
        n := x.Uint()
        number,wide = _faV4strconv.FormatUint(n,10), n > safe
    case _faV4reflect.Float32, _faV4reflect.Float64:
        f := x.Float()
        if _faV4math.IsNaN(f) || _faV4math.IsInf(f,0) { return false }
        number = _faV4strconv.FormatFloat(f,'g',-1,64)
        wide = _faV4math.Abs(f)>safe
    default:
        return false
    }
    if wide {
        if input { return false }
        number = "\""+number+"\""
    }
    *buf = append(*buf,number...)
    return len(*buf)<=limit
}

func _faV4Append(line string) bool {
    f,err := _faV4os.OpenFile(_faV4os.Getenv("FAST_ANYTHING_OUTPUT"),_faV4os.O_CREATE|_faV4os.O_APPEND|_faV4os.O_WRONLY,0600)
    if err!=nil { return false }
    _,err = f.WriteString(line)
    return f.Close()==nil && err==nil
}
`;

const record = String.raw`
var _faV4Lock _faV4sync.Mutex
var _faV4Count, _faV4Bytes int

func _faV4Before(args []interface{}) []byte {
    _faV4Lock.Lock()
    defer _faV4Lock.Unlock()
    if _faV4Count>=16 || _faV4Bytes>=8<<20 { return nil }
    // A JSON array cannot convey shared, mutable slice storage.
    for i,a := range args {
        x := _faV4reflect.ValueOf(a)
        if x.Kind()!=_faV4reflect.Slice || x.Cap()==0 { continue }
        for _,b := range args[:i] {
            y := _faV4reflect.ValueOf(b)
            if y.Kind()!=_faV4reflect.Slice || y.Cap()==0 { continue }
            if x.Pointer()<y.Pointer()+uintptr(y.Cap())*y.Type().Elem().Size() &&
               y.Pointer()<x.Pointer()+uintptr(x.Cap())*x.Type().Elem().Size() { return nil }
        }
    }
    before := _faV4Encode(args,true)
    if before!=nil { _faV4Count++ }
    return before
}

func _faV4Record(before []byte, elapsed int64, args []interface{}, value interface{}) {
    if elapsed < 0 || elapsed > 9007199254740991 { return }
    after,ret := _faV4Encode(args,false),_faV4Encode(value,false)
    if after==nil || ret==nil || len(before)+len(after)+len(ret)>8<<20 { return }
    line := _faV4fmt.Sprintf("{\"args\":%s,\"value\":%s,\"after\":%s,\"ns\":%d}\n",before,ret,after,elapsed)
    _faV4Lock.Lock()
    defer _faV4Lock.Unlock()
    if _faV4Bytes+len(line)<=8<<20 && _faV4Append(line) { _faV4Bytes += len(line) }
}
`;

const replay = String.raw`
// encoding/json silently replaces isolated UTF-16 surrogates with U+FFFD.
// The enclosing JSON syntax and UTF-8 bytes have already been validated.
func _faV4String(raw []byte) bool {
    for i:=1; i<len(raw)-1; i++ {
        if raw[i]!='\\' { continue }
        i++
        if raw[i]!='u' { continue }
        n,err := _faV4strconv.ParseUint(string(raw[i+1:i+5]),16,16)
        i+=4
        if err!=nil || (n>=0xdc00 && n<=0xdfff) { return false }
        if n>=0xd800 && n<=0xdbff {
            if i+6>=len(raw) || raw[i+1]!='\\' || raw[i+2]!='u' { return false }
            low,err := _faV4strconv.ParseUint(string(raw[i+3:i+7]),16,16)
            if err!=nil || low<0xdc00 || low>0xdfff { return false }
            i+=6
        }
    }
    return true
}

// Strict decoding prevents null scalars silently becoming zero, and fixed
// arrays being padded or truncated by encoding/json.
func _faV4Read(raw _faV4json.RawMessage, dst _faV4reflect.Value) bool {
    if string(raw)=="null" {
        k := dst.Kind()
        return k==_faV4reflect.Slice || k==_faV4reflect.Ptr || k==_faV4reflect.Map || k==_faV4reflect.Interface
    }
    if dst.Kind()==_faV4reflect.String && (raw[0]!='"' || !_faV4String(raw)) { return false }
    switch dst.Kind() {
    case _faV4reflect.Interface, _faV4reflect.Chan, _faV4reflect.Func, _faV4reflect.UnsafePointer, _faV4reflect.Uintptr, _faV4reflect.Complex64, _faV4reflect.Complex128:
        return false
    case _faV4reflect.Ptr:
        dst.Set(_faV4reflect.New(dst.Type().Elem()))
        return _faV4Read(raw,dst.Elem())
    case _faV4reflect.Map:
        var pairs [][]_faV4json.RawMessage
        if _faV4json.Unmarshal(raw,&pairs)!=nil || len(pairs)>300000 { return false }
        dst.Set(_faV4reflect.MakeMapWithSize(dst.Type(),len(pairs)))
        for _,pair := range pairs {
            if len(pair)!=2 { return false }
            k := _faV4reflect.New(dst.Type().Key()).Elem()
            v := _faV4reflect.New(dst.Type().Elem()).Elem()
            if !_faV4Read(pair[0],k) || !_faV4Read(pair[1],v) || dst.MapIndex(k).IsValid() { return false }
            dst.SetMapIndex(k,v)
        }
        return true
    case _faV4reflect.Struct:
        if dst.Type() == _faV4Time { break }
        var fields map[string]_faV4json.RawMessage
        if raw[0]!='{' || _faV4json.Unmarshal(raw,&fields)!=nil { return false }
        count := 0
        for i:=0; i<dst.NumField(); i++ {
            name := dst.Type().Field(i).Name
            if name == "_" { continue }
            count++
            part,ok := fields[name]
            if !ok { return false }
            field := dst.Field(i)
            // A field the package does not export is still part of the value.
            if !field.CanSet() { field = _faV4reflect.NewAt(field.Type(),_faV4unsafe.Pointer(field.UnsafeAddr())).Elem() }
            if !_faV4Read(part,field) { return false }
        }
        return count==len(fields)
    }
    if dst.Kind()!=_faV4reflect.Slice && dst.Kind()!=_faV4reflect.Array {
        return _faV4json.Unmarshal(raw,dst.Addr().Interface())==nil
    }
    var elems []_faV4json.RawMessage
    if _faV4json.Unmarshal(raw,&elems)!=nil || len(elems)>300000 { return false }
    if dst.Kind()==_faV4reflect.Slice {
        dst.Set(_faV4reflect.MakeSlice(dst.Type(),len(elems),len(elems)))
    }
    if len(elems)!=dst.Len() { return false }
    for i,v := range elems {
        if !_faV4Read(v,dst.Index(i)) { return false }
    }
    return true
}

var _faV4Started uint32
func _faV4Start() {
    if !_faV4atomic.CompareAndSwapUint32(&_faV4Started,0,1) { return }
    if !_faV4Replay() { _faV4os.Exit(1) }
    _faV4os.Exit(0)
}

func _faV4Replay() bool {
    f,err := _faV4os.Open(_faV4os.Getenv("FAST_ANYTHING_INPUT"))
    if err!=nil { return false }
    defer f.Close()
    scanner := _faV4bufio.NewScanner(_faV4io.LimitReader(f,16<<20+1))
    scanner.Buffer(nil,2<<20+2)
    count,input,output := 0,0,0
    for scanner.Scan() {
        count++
        row := scanner.Bytes()
        input += len(row)+1
        if count>48 || input>16<<20 || len(row)>2<<20 || !_faV4utf8.Valid(row) { return false }
        var values []_faV4json.RawMessage
        if _faV4json.Unmarshal(row,&values)!=nil || values==nil { return false }
        value,after := _faV4Call(values)
        if value==nil || after==nil { return false }
        line := _faV4fmt.Sprintf("{\"value\":%s,\"after\":%s}\n",value,after)
        output+=len(line)
        if output>32<<20 || !_faV4Append(line) { return false }
    }
    return count>0 && scanner.Err()==nil
}
`;

export function instrumentGo(text: string, site: FunctionSite, mode: ProbeMode): string {
  const names = site.args.map((_, i) => '_faV4a' + i);
  const types = site.args.map(({ type }, i) => names[i] + ' ' + type);
  const results = site.results.map((_, i) => '_faV4r' + i);
  const result = results.join(',');
  // An error travels as its message.
  const shown = results.map((name, i) => (site.results[i] === 'error' ? `_faV4Fail(${name})` : name));
  const value = !result ? 'nil' : shown.length === 1 ? shown[0]! : '[]interface{}{' + shown.join(',') + '}';
  const args = names.join(',');
  const assignment = result ? result + ' := ' : '';
  const array = '_faV4args := []interface{}{' + args + '}';
  // A method takes its receiver as the first recorded argument.
  const method = site.owner !== undefined;
  const head = method ? `func (${types[0]}) ` : 'func ';
  const listed = (method ? types.slice(1) : types).join(',');
  const passed = (method ? names.slice(1) : names).join(',');
  const call = (name: string) => (method ? `${names[0]}.${name}(${passed})` : `${name}(${passed})`);
  if (mode === 'record') {
    // The original body stays in a real function, preserving named results,
    // defers, early returns and parameter reassignment.
    const wrapper = `${head}${site.name.value}(${listed}) (${site.results.join(',')}) {
        ${array}
        _faV4before := _faV4Before(_faV4args)
        if _faV4before==nil { ${result ? 'return ' : ''}${call('_faV4Original')}${result ? '' : '; return'} }
        _faV4start := _faV4time.Now()
        ${assignment}${call('_faV4Original')}
        _faV4Record(_faV4before,_faV4time.Since(_faV4start).Nanoseconds(),_faV4args,${value})
        return ${result}
    }
    ${text.slice(site.start, site.name.start)}_faV4Original`;
    return text.slice(0, site.start) + wrapper + text.slice(site.name.end) + '\n' + encode + record;
  }
  const typed = types
    .map(
      (type, i) => `var ${type}
    if !_faV4Read(values[${i}],_faV4reflect.ValueOf(&${names[i]}).Elem()) { return nil,nil }`,
    )
    .join('\n');
  const run = `
func _faV4Call(values []_faV4json.RawMessage) ([]byte,[]byte) {
    if len(values)!=${names.length} { return nil,nil }
    ${typed}
    ${array}
    if _faV4Encode(_faV4args,true)==nil { return nil,nil }
    ${assignment}${call(site.name.value)}
    return _faV4Encode(${value},false),_faV4Encode(_faV4args,false)
}
`;
  return (
    text.slice(0, site.body) + '\n_faV4Start()\n' + text.slice(site.body) + '\n' + encode + replay + run
  );
}
