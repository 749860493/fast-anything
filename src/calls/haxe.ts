import { typed, type TypedSite } from './functional/typed.js';

export const haxe = typed('haxe', (text, site, mode) => {
  const entry = mode === 'record' ? record(site) : replay(site);
  const fields = `
  private static var faCallsV4Busy:Bool = false;
  ${mode === 'record' ? 'private static var faCallsV4Attempts:Int = 0; private static var faCallsV4Records:Int = 0;' : ''}
  private static function faCallsV4Args(args:Array<Dynamic>):String {
    var types:Array<String> = ${JSON.stringify(site.params.map((p) => p.type))};
    if(args==null || args.length!=types.length) throw "arity";
    var bytes = 0;
    for(i in 0...args.length) {
      bytes += faCallsV4Size(args[i],types[i]);
      if(bytes>2097152) throw "size";
      if(Std.isOfType(args[i],Array)) for(j in 0...i) if(args[i]==args[j]) throw "alias";
    }
    var json=faCallsV4Json(args);
    if(haxe.io.Bytes.ofString(json).length>2097152) throw "size";
    return json;
  }
  private static function faCallsV4Append(data:Dynamic):Void {
    var row=faCallsV4Json(data)+"\\n";
    var path=Sys.getEnv("FAST_ANYTHING_OUTPUT");
    var used=sys.FileSystem.exists(path)?sys.FileSystem.stat(path).size:0;
    if(used + haxe.io.Bytes.ofString(row).length > ${mode === 'record' ? 8388608 : 33554432}) throw "size";
    var out=sys.io.File.append(path,true);
    out.writeString(row);
    out.close();
  }
  ${size}`;
  return (
    text.slice(0, site.open) +
    '\n' +
    entry +
    '\n' +
    text.slice(site.open, site.end) +
    '\n' +
    fields +
    '\n' +
    text.slice(site.end)
  );
});

const size = `
  // Some Haxe targets emit raw NUL and other control characters in JSON.
  private static function faCallsV4Json(data:Dynamic):String {
    var s=haxe.Json.stringify(data);
    var out=new StringBuf();
    var start=0;
    for(i in 0...s.length) {
      var c=StringTools.fastCodeAt(s,i);
      if(c<32) {
        out.addSub(s,start,i-start);
        out.add("\\\\u"+StringTools.hex(c,4));
        start=i+1;
      }
    }
    if(start==0) return s;
    out.addSub(s,start);
    return out.toString();
  }
  private static function faCallsV4Size(x:Dynamic,kind:String):Int {
    if(x==null) throw "null";
    switch(kind) {
      case "Int": if(Std.isOfType(x,Int) && x >= -2147483648 && x <= 2147483647) return 1;
      case "Bool": if(Std.isOfType(x,Bool)) return 4;
      case "String": if(Std.isOfType(x,String)) return (cast x:String).length;
      case "Array<Int>", "Array<String>":
        if(Std.isOfType(x,Array)) {
          var a:Array<Dynamic> = cast x;
          if(a.length>300000) throw "size";
          var n=0;
          for(item in a) {
            n+=faCallsV4Size(item,kind=="Array<Int>"?"Int":"String");
            if(n>8388608) throw "size";
          }
          return n;
        }
    }
    throw "type";
  }`;

function invoke(site: TypedSite, args: string) {
  const call = site.binding.name + '(' + args + ');';
  return site.result === 'Void' ? call + ' var faCallsV4Value:Dynamic=null;' : 'var faCallsV4Value=' + call;
}

function record(site: TypedSite) {
  const args = site.params.map((p) => p.name).join(', ');
  return `if(!faCallsV4Busy && faCallsV4Records<16 && faCallsV4Attempts<64) {
    faCallsV4Busy=true;
    faCallsV4Attempts++;
    var faCallsV4ArgsNow:Array<Dynamic>=[${args}];
    var faCallsV4Before:Null<String>=null;
    try {faCallsV4Before=faCallsV4Args(faCallsV4ArgsNow);} catch(faCallsV4Skip:Dynamic) {}
    if(faCallsV4Before!=null) {
      try {
        var faCallsV4Start=haxe.Timer.stamp();
        ${invoke(site, args)}
        var faCallsV4Ns=Math.ffloor((haxe.Timer.stamp()-faCallsV4Start)*1e9);
        try {
          if(faCallsV4Value!=null) faCallsV4Size(faCallsV4Value,"${site.result}");
          faCallsV4Args(faCallsV4ArgsNow);
          faCallsV4Append({args:haxe.Json.parse(faCallsV4Before),value:faCallsV4Value,after:faCallsV4ArgsNow,ns:faCallsV4Ns});
          faCallsV4Records++;
        } catch(faCallsV4Skip:Dynamic) {}
        faCallsV4Busy=false;
        return${site.result === 'Void' ? '' : ' faCallsV4Value'};
      } catch(faCallsV4Error:Dynamic) {
        faCallsV4Busy=false;
        throw faCallsV4Error;
      }
    }
    faCallsV4Busy=false;
  }`;
}

function replay(site: TypedSite) {
  const args = site.params.map((_, i) => 'faCallsV4Input[' + i + ']').join(', ');
  return String.raw`if(!faCallsV4Busy) {
    faCallsV4Busy=true;
    try {
      var faCallsV4Lines=sys.io.File.getContent(Sys.getEnv("FAST_ANYTHING_INPUT")).split("\n");
      if(faCallsV4Lines[faCallsV4Lines.length-1]=="") faCallsV4Lines.pop();
      for(faCallsV4Line in faCallsV4Lines) {
        if(haxe.io.Bytes.ofString(faCallsV4Line).length>2097152) throw "size";
        var faCallsV4Parsed:Dynamic=haxe.Json.parse(faCallsV4Line);
        if(!Std.isOfType(faCallsV4Parsed,Array)) throw "args";
        var faCallsV4Input:Array<Dynamic>=cast faCallsV4Parsed;
        faCallsV4Args(faCallsV4Input);
        ${invoke(site, args)}
        if(faCallsV4Value!=null) faCallsV4Size(faCallsV4Value,"${site.result}");
        faCallsV4Args(faCallsV4Input);
        faCallsV4Append({value:faCallsV4Value,after:faCallsV4Input});
      }
    } catch(faCallsV4Error:Dynamic) { Sys.exit(2); }
    Sys.exit(0);
  }`;
}
