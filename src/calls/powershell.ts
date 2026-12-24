import type { ProbeMode, Shape } from './types.js';
import { bracedSites, parameters, scriptAdapter, type Site } from './scripting/source.js';

const types = new Map<string, Shape>([
  ['int', 'int'],
  ['int32', 'int'],
  ['long', 'int'],
  ['int64', 'int'],
  ['uint', 'uint'],
  ['uint32', 'uint'],
  ['ulong', 'uint'],
  ['uint64', 'uint'],
  ['bool', 'bool'],
  ['string', 'string'],
  ['double', 'json'],
  ['array', 'json'],
  ['object', 'json'],
  ['hashtable', 'json'],
  ['pscustomobject', 'json'],
]);
type PowerShellSite = Site & { types: string[] };

function powershellSites(code: string) {
  if (
    /\b(?:Set-Alias|New-Alias|Set-Item\s+(?:function|alias):|function:|alias:)|\$(?:args|input|PSCmdlet|PSBoundParameters|MyInvocation)\b/i.test(
      code,
    )
  )
    return [];
  const header = /function\s+([a-z_][\w-]*)\s*(?:\(([^()]*)\)\s*)?\{/iy;
  const param = /\s*param\s*\(([^()]*)\)/iy;
  return bracedSites<PowerShellSite>(code, (at, line) => {
    header.lastIndex = at;
    const match = header.exec(code);
    if (!match) return;
    const name = match[1]!;
    param.lastIndex = header.lastIndex;
    const block = param.exec(code);
    const entry = block ? param.lastIndex : header.lastIndex;
    const rest = /\s*(?:\[[^\]\r\n]*\(|(?:param|process|begin|end|dynamicparam|clean)\b)/iy;
    rest.lastIndex = entry;
    if ((block && match[2] !== undefined) || rest.test(code)) return;
    const list = (match[2] ?? block?.[1] ?? '').trim();
    const names: string[] = [],
      declared: string[] = [],
      shapes: Shape[] = [];
    for (const item of list ? parameters(list) : []) {
      const arg = /^(?:\[\s*(\w+)(\[\])?\s*\]\s*)?\$([a-z_]\w*)$/i.exec(item);
      if (!arg) return;
      const type = arg[1]?.toLowerCase() ?? 'object';
      const shape = types.get(type);
      const key = arg[3]!;
      if (
        !shape ||
        (arg[2] && ['array', 'double', 'hashtable', 'pscustomobject'].includes(type)) ||
        /^(?:_|args|this|input|null|true|false|host|executioncontext|error|psitem|pid|env)$/i.test(key)
      )
        return;
      names.push(key);
      declared.push(type + (arg[2] ?? ''));
      shapes.push(
        !arg[2]
          ? shape
          : shape === 'int'
            ? 'ints'
            : shape === 'uint'
              ? 'uints'
              : shape === 'string'
                ? 'strings'
                : 'json',
      );
    }
    if (new Set(names.map((s) => s.toLowerCase())).size !== names.length) return;
    const signature = name + '(' + names.map((p, i) => '[' + declared[i] + ']$' + p).join(',') + ')';
    return { entry, names, types: declared, binding: { name, line, parameters: shapes, signature } };
  });
}

function emit(site: PowerShellSite, mode: ProbeMode) {
  const record = mode === 'record';
  const init = site.names.map((name, i) => `$__fa_probe_args[${i}] = $${name}`).join('\n      ');
  // Deserialize concrete types before calling. Letting PowerShell bind a
  // generic object[] to int[] would copy it and hide array mutations.
  const decode = site.types
    .map((type, i) => {
      const expr = ['object', 'array', 'object[]', 'hashtable', 'pscustomobject', 'double'].includes(type)
        ? `__fa_probe_decode ($__fa_probe_root[${i}])`
        : `[System.Text.Json.JsonSerializer]::Deserialize($__fa_probe_root[${i}].GetRawText(), [${type}])`;
      const check =
        type === 'object' || (type.endsWith('[]') && type !== 'object[]')
          ? ''
          : type === 'array' || type === 'object[]'
            ? `if ($null -ne $__fa_probe_args[${i}] -and $__fa_probe_args[${i}] -isnot [array]) { throw 86 }`
            : type === 'double'
              ? `if ($__fa_probe_args[${i}] -isnot [double] -and $__fa_probe_args[${i}] -isnot [int] -and $__fa_probe_args[${i}] -isnot [long]) { throw 86 }
        $__fa_probe_args[${i}] = [double]$__fa_probe_args[${i}]`
              : type === 'hashtable' || type === 'pscustomobject'
                ? `if ($null -ne $__fa_probe_args[${i}] -and $__fa_probe_args[${i}] -isnot [${type}]) { throw 86 }`
                : `if ($null -eq $__fa_probe_args[${i}]) { throw 86 }`;
      return `$__fa_probe_args[${i}] = ${expr}
        ${check}`;
    })
    .join('\n        ');
  return `
  if (${
    record
      ? "$args.Count -eq 0 -and $ExecutionContext.SessionState.PSVariable.GetValue('script:__fa_probe_count', 0) -lt 16"
      : "-not $ExecutionContext.SessionState.PSVariable.GetValue('script:__fa_probe_busy', $false)"
  }) {
    ${record ? '$__fa_probe_saving = $false' : ''}
    try {
      $__fa_probe_utf8 = [Text.UTF8Encoding]::new($false,$true)
      $__fa_probe_args = [object[]]::new(${site.names.length})
      function __fa_probe_copy($v, $before, $depth=0) {
        if ($depth -ge 16 -or (--$__fa_probe_budget.left) -lt 0) { throw 86 }
        if ($null -eq $v -or $v -is [bool]) { return $v }
        if ($v -is [string]) {
          $__fa_probe_budget.left -= $__fa_probe_utf8.GetByteCount($v)
          if ($__fa_probe_budget.left -lt 0) { throw 86 }
          return [string]$v
        }
        if ($v -is [int] -or $v -is [uint32] -or $v -is [long] -or $v -is [uint64]) {
          if ($v -gt 9007199254740991L -or ($v -is [long] -and $v -lt -9007199254740991L)) {
            if ($before) { throw 86 }
            return [string]$v
          }
          return [long]$v
        }
        if ($v -is [double]) {
          if ([double]::IsNaN($v) -or [double]::IsInfinity($v)) { throw 86 }
          # A whole number written as a number would come back as an integer.
          if ($v -eq [Math]::Truncate($v) -and [Math]::Abs($v) -lt 1e15) {
            $tag = [Collections.Generic.Dictionary[string,object]]::new()
            $tag['__fa'] = 'float'; $tag['v'] = [long]$v
            return $tag
          }
          return $v
        }
        if ($v -is [Collections.IDictionary] -and ($v -is [hashtable] -or $v -is [Collections.Specialized.OrderedDictionary])) {
          if ($v.Count -gt 300000 -or !$__fa_probe_seen.Add($v)) { throw 86 }
          $ordered = $v -is [Collections.Specialized.OrderedDictionary]
          $keys = @($v.Keys)
          # A plain hashtable has no order of its own: write it sorted, so two runs agree.
          if (!$ordered) { $keys = @($keys | Sort-Object { $_.GetType().Name }, { $_ }) }
          $pairs = [object[]]::new($keys.Count)
          for ($i=0; $i -lt $pairs.Length; $i++) {
            $key = $keys[$i]
            if ($key -isnot [string] -and $key -isnot [int] -and $key -isnot [long]) { throw 86 }
            $pairs[$i] = [object[]]@((__fa_probe_copy $key $before ($depth+1)), (__fa_probe_copy $v[$key] $before ($depth+1)))
          }
          if (!$before) { $null = $__fa_probe_seen.Remove($v) }
          $tag = [Collections.Generic.Dictionary[string,object]]::new()
          $tag['__fa'] = 'map'; $tag['ordered'] = $ordered; $tag['pairs'] = $pairs
          return $tag
        }
        $kind = switch ($v.GetType().FullName) {
          'System.Collections.ArrayList' { 'arraylist' }
          { $_ -eq [Collections.Generic.List[object]].FullName } { 'object' }
          { $_ -eq [Collections.Generic.List[string]].FullName } { 'string' }
          { $_ -eq [Collections.Generic.List[int]].FullName } { 'int' }
          { $_ -eq [Collections.Generic.List[long]].FullName } { 'long' }
          { $_ -eq [Collections.Generic.List[double]].FullName } { 'double' }
          { $_ -eq [Collections.Generic.List[bool]].FullName } { 'bool' }
          default { $null }
        }
        if ($kind) {
          # A list that grows: its kind and its items.
          if ($v.Count -gt 300000 -or $v.Count -gt $__fa_probe_budget.left -or !$__fa_probe_seen.Add($v)) { throw 86 }
          $items = [object[]]::new($v.Count)
          for ($i=0; $i -lt $items.Length; $i++) {
            $items[$i] = __fa_probe_copy $v[$i] $before ($depth+1)
          }
          if (!$before) { $null = $__fa_probe_seen.Remove($v) }
          $tag = [Collections.Generic.Dictionary[string,object]]::new()
          $tag['__fa'] = 'list'; $tag['of'] = $kind; $tag['items'] = $items
          return $tag
        }
        if ($v -is [Management.Automation.PSCustomObject]) {
          if (!$__fa_probe_seen.Add($v)) { throw 86 }
          $props = [Collections.Generic.List[object]]::new()
          foreach ($p in $v.PSObject.Properties) {
            if ($p.MemberType -ne 'NoteProperty') { throw 86 }
            $props.Add([object[]]@([string]$p.Name, (__fa_probe_copy $p.Value $before ($depth+1))))
          }
          if (!$before) { $null = $__fa_probe_seen.Remove($v) }
          $tag = [Collections.Generic.Dictionary[string,object]]::new()
          $tag['__fa'] = 'obj'; $tag['props'] = $props.ToArray()
          return $tag
        }
        if ($v -isnot [array] -or $v.Rank -ne 1 -or $v.Length -gt 300000 -or $v.Length -gt $__fa_probe_budget.left -or !$__fa_probe_seen.Add($v)) { throw 86 }
        if ($v -is [int[]] -or $v -is [uint32[]]) {
          if (!$before) { $null = $__fa_probe_seen.Remove($v) }
          return ,$v
        }
        $items = [object[]]::new($v.Length)
        for ($i=0; $i -lt $items.Length; $i++) {
          $items[$i] = __fa_probe_copy $v[$i] $before ($depth+1)
        }
        if (!$before) { $null = $__fa_probe_seen.Remove($v) }
        return ,$items
      }
      function __fa_probe_encode($v, $before) {
        $__fa_probe_seen = [Collections.Generic.HashSet[object]]::new()
        $__fa_probe_budget = @{left=8388608}
        if ($before) { $__fa_probe_budget.left = 2097152 }
        $clean = __fa_probe_copy $v $before
        return [System.Text.Json.JsonSerializer]::Serialize($clean,[object])
      }
      function __fa_probe_write([string]$line) {
        $bytes = $__fa_probe_utf8.GetBytes($line+[char]10)
        $stream = [IO.File]::Open($env:FAST_ANYTHING_OUTPUT, 'Append','Write','Read')
        try {
          if ($stream.Length + $bytes.Length -gt ${record ? 8388608 : 33554432}) { ${record ? 'return' : 'throw 86'} }
          $stream.Write($bytes,0,$bytes.Length)
        } finally { $stream.Dispose() }
      }
      ${
        record
          ? `
      ${init}
      $__fa_probe_json = __fa_probe_encode $__fa_probe_args $true
      if ($__fa_probe_utf8.GetByteCount($__fa_probe_json) -le 2097152) {
        $__fa_probe_saving = $true
        __fa_probe_write ('{"args":'+$__fa_probe_json+'}')
        $script:__fa_probe_count = 1 + $ExecutionContext.SessionState.PSVariable.GetValue('script:__fa_probe_count',0)
      }`
          : `
      $script:__fa_probe_busy = $true
      $ErrorActionPreference = 'Stop'
      $__fa_probe_command = $MyInvocation.MyCommand
      function __fa_probe_decode($element,$depth=0) {
        if ($depth -gt 16) { throw 86 }
        switch ($element.ValueKind.ToString()) {
          'Array' {
            $items = [object[]]::new($element.GetArrayLength())
            for ($i=0; $i -lt $items.Length; $i++) {
              $items[$i] = __fa_probe_decode ($element[$i]) ($depth+1)
            }
            return ,$items
          }
          'String' { return $element.GetString() }
          'True' { return $true }
          'False' { return $false }
          'Null' { return $null }
          'Number' {
            $n = [long]0
            if (!$element.TryGetInt64([ref]$n)) { return $element.GetDouble() }
            if ($n -ge [int]::MinValue -and $n -le [int]::MaxValue) { return [int]$n }
            return $n
          }
          'Object' {
            $tag = [Text.Json.JsonElement]::new()
            if (!$element.TryGetProperty('__fa', [ref]$tag)) { throw 86 }
            switch -CaseSensitive ($tag.GetString()) {
              'float' { return [double]$element.GetProperty('v').GetInt64() }
              'list' {
                $list = switch -CaseSensitive ($element.GetProperty('of').GetString()) {
                  'arraylist' { [Collections.ArrayList]::new() }
                  'object' { [Collections.Generic.List[object]]::new() }
                  'string' { [Collections.Generic.List[string]]::new() }
                  'int' { [Collections.Generic.List[int]]::new() }
                  'long' { [Collections.Generic.List[long]]::new() }
                  'double' { [Collections.Generic.List[double]]::new() }
                  'bool' { [Collections.Generic.List[bool]]::new() }
                  default { throw 86 }
                }
                foreach ($item in $element.GetProperty('items').EnumerateArray()) {
                  $null = $list.Add((__fa_probe_decode $item ($depth+1)))
                }
                return ,$list
              }
              'map' {
                $map = if ($element.GetProperty('ordered').GetBoolean()) { [ordered]@{} } else { @{} }
                foreach ($pair in $element.GetProperty('pairs').EnumerateArray()) {
                  if ($pair.GetArrayLength() -ne 2) { throw 86 }
                  $key = __fa_probe_decode ($pair[0]) ($depth+1)
                  if (($key -isnot [string] -and $key -isnot [int] -and $key -isnot [long]) -or $map.Contains($key)) { throw 86 }
                  $map[$key] = __fa_probe_decode ($pair[1]) ($depth+1)
                }
                return $map
              }
              'obj' {
                $made = [ordered]@{}
                foreach ($pair in $element.GetProperty('props').EnumerateArray()) {
                  if ($pair.GetArrayLength() -ne 2 -or $pair[0].ValueKind.ToString() -ne 'String' -or $made.Contains($pair[0].GetString())) { throw 86 }
                  $made[$pair[0].GetString()] = __fa_probe_decode ($pair[1]) ($depth+1)
                }
                return [pscustomobject]$made
              }
              default { throw 86 }
            }
          }
          default { throw 86 }
        }
      }
      foreach ($__fa_probe_line in [IO.File]::ReadLines($env:FAST_ANYTHING_INPUT, $__fa_probe_utf8)) {
        if ($__fa_probe_utf8.GetByteCount($__fa_probe_line) -gt 2097152) { throw 86 }
        $__fa_probe_doc = [System.Text.Json.JsonDocument]::Parse($__fa_probe_line)
        try {
          $__fa_probe_root = $__fa_probe_doc.RootElement
          if ($__fa_probe_root.GetArrayLength() -ne ${site.names.length}) { throw 86 }
          ${decode}
          $null = __fa_probe_encode $__fa_probe_args $true
        } finally { $__fa_probe_doc.Dispose() }
        $__fa_probe_value = & $__fa_probe_command @__fa_probe_args
        $__fa_probe_result = __fa_probe_encode $__fa_probe_value $false
        $__fa_probe_after = __fa_probe_encode $__fa_probe_args $false
        __fa_probe_write ('{"after":'+$__fa_probe_after+',"value":'+$__fa_probe_result+'}')
      }
      exit 0`
      }
    } catch { ${record ? 'if ($__fa_probe_saving) { exit 86 }' : 'exit 86'}
    }
  }`;
}
export const powershell = scriptAdapter('powershell', powershellSites, emit);
