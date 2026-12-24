import type { ProbeMode } from '../types.js';

export function fsharpHelper(mode: ProbeMode) {
  return String.raw`module private __faCalls =
    let gate = new global.System.Threading.SemaphoreSlim(1,1)
    let utf8 = global.System.Text.UTF8Encoding(false,true)
    let fail () = raise (global.System.FormatException())
    let append (row:string) =
        let path = global.System.Environment.GetEnvironmentVariable("FAST_ANYTHING_OUTPUT")
        let info = global.System.IO.FileInfo(path)
        let size = if info.Exists then info.Length else 0L
        if size + int64 (utf8.GetByteCount(row)) + 1L > ${mode === 'record' ? 8 : 32}L * 1024L * 1024L then fail ()
        global.System.IO.File.AppendAllText(path, row + "\n", utf8)
    let rec encode (w:global.System.Text.Json.Utf8JsonWriter) input depth (x:obj) =
        let limit = if input then 2097152 else 8388608
        match x with
        | null when not input -> w.WriteNullValue()
        | :? int as n -> w.WriteNumberValue(n)
        | :? int64 as n ->
            if n >= -9007199254740991L && n <= 9007199254740991L then w.WriteNumberValue(n)
            elif input then fail ()
            else w.WriteStringValue(n.ToString(global.System.Globalization.CultureInfo.InvariantCulture))
        | :? bool as b -> w.WriteBooleanValue(b)
        | :? string as s when s.Length <= limit && utf8.GetByteCount(s) <= limit -> w.WriteStringValue(s)
        | :? global.System.Array as a when depth < 2 && a.Rank = 1 && a.Length <= 300000 ->
            w.WriteStartArray()
            for item in a do encode w input (depth + 1) item
            w.WriteEndArray()
        | _ -> fail ()
        if w.BytesCommitted + int64 w.BytesPending > int64 limit then fail ()
    let json input x =
        use bytes = new global.System.IO.MemoryStream()
        use w = new global.System.Text.Json.Utf8JsonWriter(bytes)
        encode w input 0 x
        w.Flush()
        utf8.GetString(bytes.GetBuffer(),0,int bytes.Length)
${mode === 'record' ? writer : ''}`;
}

const writer = String.raw`
    let mutable private attempts = 0
    let mutable private records = 0
    let claim () =
        if records < 16 && attempts < 64 && gate.Wait(0) then
            attempts <- attempts + 1
            true
        else false
    let capture (args:obj array) =
        try
            for i = 0 to args.Length-1 do
                if args.[i] :? global.System.Array then
                    for j = 0 to i-1 do
                        if global.System.Object.ReferenceEquals(args.[i],args.[j]) then fail ()
            Some (json true args)
        with _ -> None
    let save before value after (ticks:int64) =
        match before with
        | Some s when records < 16 ->
            try
                let ns = int64 (float ticks * 1.0e9 / float global.System.Diagnostics.Stopwatch.Frequency)
                append ("{\"args\":" + s + ",\"value\":" + json false value + ",\"after\":" + json false after + ",\"ns\":" + ns.ToString(global.System.Globalization.CultureInfo.InvariantCulture) + "}")
                records <- records + 1
            with _ -> ()
        | _ -> ()`;
