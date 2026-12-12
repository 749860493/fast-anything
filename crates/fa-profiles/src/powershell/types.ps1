# Loads fast-anything's bridge types (Bridge.cs next to this file), compiled once per PowerShell
# edition and kept beside it. Dot-sourced by fast-anything's own scripts; not meant to be used by hand.
if (-not ('FastAnything.Port' -as [type])) {
    $__fa_core = $PSVersionTable.PSEdition -eq 'Core'
    $__fa_dll = Join-Path $PSScriptRoot ('fa_bridge_/*HASH*/_' + $(if ($__fa_core) { 'core' } else { 'desktop' }) + '.dll')
    if (Test-Path -LiteralPath $__fa_dll) { try { Add-Type -LiteralPath $__fa_dll -ErrorAction Stop } catch { } }
    if (-not ('FastAnything.Port' -as [type])) {
        $__fa_src = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Bridge.cs'))
        if ($__fa_core) { $__fa_src = "#define FA_CORE`n" + $__fa_src }
        try {
            $__fa_tmp = "$__fa_dll.$PID.tmp"
            Add-Type -TypeDefinition $__fa_src -OutputAssembly $__fa_tmp -ErrorAction Stop -WarningAction SilentlyContinue
            Move-Item -LiteralPath $__fa_tmp -Destination $__fa_dll -Force -ErrorAction Stop
            Add-Type -LiteralPath $__fa_dll -ErrorAction Stop
        } catch {
            if (-not ('FastAnything.Port' -as [type])) { Add-Type -TypeDefinition $__fa_src -ErrorAction Stop -WarningAction SilentlyContinue }
        }
    }
}
