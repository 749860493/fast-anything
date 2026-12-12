# fast-anything's PowerShell reader: every top-level function of the files listed in $args[0],
# with what stops it from moving to Rust, as JSON in $args[1]. Uses PowerShell's own parser.
# Not meant to be run by hand.
$ErrorActionPreference = 'Stop'
$Ast = [System.Management.Automation.Language.Ast]
$files = @([IO.File]::ReadAllLines($args[0]) | Where-Object { $_ })

$K_IO = @('Write-Host', 'Write-Verbose', 'Write-Warning', 'Write-Error', 'Write-Debug', 'Write-Information', 'Write-Progress',
    'Read-Host', 'Get-Content', 'Set-Content', 'Add-Content', 'Clear-Content', 'Out-File', 'Out-Host', 'Out-Default', 'Out-Printer',
    'Out-GridView', 'Get-ChildItem', 'Get-Item', 'Get-ItemProperty', 'Set-ItemProperty', 'Test-Path', 'Resolve-Path', 'Remove-Item',
    'New-Item', 'Copy-Item', 'Move-Item', 'Rename-Item', 'Invoke-WebRequest', 'Invoke-RestMethod', 'Start-Process', 'Stop-Process',
    'Get-Process', 'Start-Sleep', 'Invoke-Expression', 'Invoke-Command', 'Import-Module', 'Remove-Module', 'Export-Csv', 'Import-Csv',
    'Export-Clixml', 'Import-Clixml', 'Start-Job', 'Receive-Job', 'Wait-Job', 'Set-Location', 'Get-Location', 'Push-Location',
    'Pop-Location', 'Set-Variable', 'New-Variable', 'Remove-Variable', 'Clear-Host', 'Get-Service', 'Get-CimInstance',
    'Get-WmiObject', 'Add-Type', 'Tee-Object', 'Start-Transcript', 'Stop-Transcript', 'Send-MailMessage', 'Get-Clipboard',
    'Set-Clipboard', 'Get-Command', 'Get-Variable', 'Get-Host', 'Get-Culture', 'Get-FileHash', 'Expand-Archive', 'Compress-Archive',
    'cat', 'gc', 'type', 'sc', 'ac', 'ls', 'dir', 'gci', 'gi', 'rm', 'del', 'erase', 'ri', 'rd', 'rmdir', 'ni', 'mkdir', 'md', 'cp',
    'copy', 'cpi', 'mv', 'move', 'mi', 'ren', 'iwr', 'irm', 'curl', 'wget', 'saps', 'start', 'spps', 'kill', 'gps', 'ps', 'sleep',
    'iex', 'icm', 'ipmo', 'cd', 'chdir', 'sl', 'pwd', 'gl', 'pushd', 'popd', 'sv', 'set', 'nv', 'rv', 'cls', 'clear', 'tee', 'gcm',
    'gv', 'exit')
$K_NONDET = @('Get-Random', 'Get-Date', 'New-Guid', 'New-TemporaryFile', 'Get-Uptime', 'Measure-Command')
$K_PURE = @('ForEach-Object', 'Where-Object', 'Sort-Object', 'Select-Object', 'Measure-Object', 'Group-Object', 'Write-Output',
    'New-Object', 'Out-Null', 'Out-String', 'Join-String', 'Compare-Object', 'Get-Unique', 'Select-String', 'ConvertTo-Json',
    'ConvertFrom-Json', 'ConvertTo-Csv', 'ConvertFrom-Csv', 'ConvertFrom-StringData', 'Split-Path', 'Join-Path', 'Get-Member',
    'Format-List', 'Format-Table', 'New-TimeSpan', 'Test-Json',
    '%', 'foreach', '?', 'where', 'sort', 'select', 'measure', 'group', 'echo', 'write', 'compare', 'diff', 'gu', 'sls', 'gm',
    'fl', 'ft')
$K_SELF = @('args', 'input', 'MyInvocation', 'PSCmdlet', 'PSBoundParameters', 'this')
$K_AUTO = @('_', 'PSItem', 'null', 'true', 'false', 'Matches', 'Error', 'LASTEXITCODE', 'foreach', 'switch', 'StackTrace', '?', '^',
    '$', 'OFS', 'ErrorActionPreference', 'PSScriptRoot', 'PSCommandPath', 'Host', 'PSVersionTable', 'IsWindows', 'IsLinux',
    'IsMacOS', 'IsCoreCLR', 'PID', 'PWD', 'HOME', 'PSCulture', 'PSUICulture', 'ExecutionContext', 'NestedPromptLevel', 'ShellId',
    'PSHOME', 'VerbosePreference', 'DebugPreference', 'WarningPreference', 'InformationPreference', 'ProgressPreference',
    'ConfirmPreference', 'WhatIfPreference', 'Event', 'Sender', 'EventArgs', 'PSDefaultParameterValues', 'FormatEnumerationLimit',
    'MaximumHistoryCount', 'PSNativeCommandUseErrorActionPreference', 'PSStyle', 'EnabledExperimentalFeatures', 'Profile',
    'ConsoleFileName', 'PSSessionOption', 'PSEmailServer', 'OutputEncoding', 'PSDebugContext', 'PSEdition')
$K_ENVIRONMENT = @('PSScriptRoot', 'PSCommandPath', 'Host', 'PID', 'PWD', 'HOME', 'PSCulture', 'PSUICulture', 'Profile', 'PSHOME',
    'Error', 'LASTEXITCODE', 'ExecutionContext')
$IO_TYPES = '^(System\.)?(Console|Environment|IO\.|Net\.|Diagnostics\.Process|Threading\.|Management\.|Windows\.|Data\.|Web\.|Runtime\.InteropServices)'
$NONDET_TYPES = '^(System\.)?(Random|Guid|DateTime|DateTimeOffset|Diagnostics\.Stopwatch|Security\.Cryptography\.RandomNumberGenerator|TimeZoneInfo|Globalization\.CultureInfo)$'

function Find-All($node, [type]$type, [bool]$nested = $true) {
    $node.FindAll({ param($n) $n -is $type }.GetNewClosure(), $nested)
}

function Read-File($path) {
    $tokens = $null; $errors = $null
    $tree = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { return @() }
    $text = $tree.Extent.Text
    $defs = @($tree.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] })
    $top = @($defs | ForEach-Object { $_.Name })
    $out = New-Object System.Collections.Generic.List[object]
    foreach ($f in $defs) {
        $blockers = New-Object System.Collections.Generic.List[string]
        $warnings = New-Object System.Collections.Generic.List[string]
        $body = $f.Body
        $params = @()
        if ($f.Parameters) { $params = @($f.Parameters) } elseif ($body.ParamBlock) { $params = @($body.ParamBlock.Parameters) }

        # where it lives
        $rest = $text.Substring($f.Extent.EndOffset)
        $eol = $rest.IndexOf([char]10)
        if ($eol -ge 0) { $rest = $rest.Substring(0, $eol) }
        $rest = $rest.Trim()
        $wrappable = $true
        if ($rest -and -not $rest.StartsWith('#')) { $blockers.Add('shares its last line with other code: put what follows the closing } on a new line'); $wrappable = $false }
        if ($f.IsFilter -or $f.IsWorkflow) { $blockers.Add('is a filter or workflow, not a function'); $wrappable = $false }
        if ($f.Name.Contains(':')) { $blockers.Add('is defined with a scope prefix (' + $f.Name + ')'); $wrappable = $false }
        if (@($top | Where-Object { $_ -eq $f.Name }).Count -gt 1) { $blockers.Add('is defined more than once in this file'); $wrappable = $false }

        # how it is called
        if ($body.BeginBlock -or $body.ProcessBlock -or $body.DynamicParamBlock) { $blockers.Add('takes pipeline input (begin/process blocks)'); $wrappable = $false }
        foreach ($p in $params) {
            foreach ($a in $p.Attributes) {
                if ($a -is [System.Management.Automation.Language.AttributeAst]) {
                    foreach ($n in $a.NamedArguments) {
                        if ($n.ArgumentName -match '^(ValueFromPipeline|ValueFromPipelineByPropertyName|ValueFromRemainingArguments|ParameterSetName)$') {
                            $blockers.Add('takes pipeline input or parameter sets (' + $n.ArgumentName + ')'); $wrappable = $false
                        }
                    }
                } elseif ($a.TypeName.Name -eq 'ref') { $blockers.Add('takes a [ref] parameter') ; $wrappable = $false }
            }
        }

        # what it does
        $io = New-Object System.Collections.Generic.List[string]
        $nondet = New-Object System.Collections.Generic.List[string]
        $unknown = New-Object System.Collections.Generic.List[string]
        $helpers = New-Object System.Collections.Generic.List[string]
        foreach ($c in (Find-All $body ([System.Management.Automation.Language.CommandAst]))) {
            $name = $c.GetCommandName()
            if (-not $name) { $unknown.Add($c.CommandElements[0].Extent.Text); continue }
            if ($name -eq $f.Name) { continue }
            if ($top -contains $name) { if (-not $helpers.Contains($name)) { $helpers.Add($name) } }
            elseif ($K_IO -contains $name) { $io.Add($name) }
            elseif ($K_NONDET -contains $name) { $nondet.Add($name) }
            elseif ($script:ALL -contains $name) { $warnings.Add("calls $name from another file: the port has to do the same") }
            elseif ($K_PURE -notcontains $name) { $unknown.Add($name) }
            if ($name -eq 'New-Object' -and $c.CommandElements.Count -gt 1) {
                $t = $c.CommandElements[1].Extent.Text.Trim('"', "'")
                if ($t -eq '-TypeName' -and $c.CommandElements.Count -gt 2) { $t = $c.CommandElements[2].Extent.Text.Trim('"', "'") }
                if ($t -match $IO_TYPES) { $io.Add($t) } elseif ($t -match $NONDET_TYPES) { $nondet.Add($t) }
            }
        }
        foreach ($m in (Find-All $body ([System.Management.Automation.Language.MemberExpressionAst]))) {
            if ($m.Expression -is [System.Management.Automation.Language.TypeExpressionAst]) {
                $t = $m.Expression.TypeName.FullName
                $member = '[' + $t + ']::' + $m.Member.Extent.Text
                if ($t -match $IO_TYPES) { $io.Add($member) }
                elseif ($t -match $NONDET_TYPES -and $m.Member.Extent.Text -match '^(Now|UtcNow|Today|NewGuid|new|StartNew|GetTimestamp|Create|Local|CurrentCulture|CurrentUICulture|Shared)$') { $nondet.Add($member) }
            }
        }
        if (@(Find-All $body ([System.Management.Automation.Language.FileRedirectionAst])).Count) { $io.Add('> (redirection to a file)') }
        if ($io.Count) { $blockers.Add('does I/O: ' + ((@($io | Select-Object -Unique) | Select-Object -First 3) -join ', ')) }
        if ($nondet.Count) { $blockers.Add('not deterministic: ' + ((@($nondet | Select-Object -Unique) | Select-Object -First 3) -join ', ')) }
        if ($unknown.Count) { $blockers.Add('does I/O: runs ' + ((@($unknown | Select-Object -Unique) | Select-Object -First 3) -join ', ') + ', which fast-anything can''t see into') }

        # variables: its own (parameters and what it assigns) or someone else's
        $own = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
        foreach ($p in $params) { [void]$own.Add($p.Name.VariablePath.UserPath) }
        foreach ($p in (Find-All $body ([System.Management.Automation.Language.ParameterAst]))) { [void]$own.Add($p.Name.VariablePath.UserPath) }
        $wrote = New-Object System.Collections.Generic.List[string]
        foreach ($a in (Find-All $body ([System.Management.Automation.Language.AssignmentStatementAst]))) {
            foreach ($v in (Find-All $a.Left ([System.Management.Automation.Language.VariableExpressionAst]))) {
                # $a[0] = ... and $a.x = ... change a value, they don't make a variable
                $direct = $true
                for ($up = $v.Parent; $up -and $up -ne $a; $up = $up.Parent) {
                    if ($up -is [System.Management.Automation.Language.IndexExpressionAst] -or $up -is [System.Management.Automation.Language.MemberExpressionAst]) { $direct = $false }
                }
                if (-not $direct) { continue }
                if ($v.VariablePath.IsUnqualified) { [void]$own.Add($v.VariablePath.UserPath) }
                elseif ($v.VariablePath.UserPath -notmatch '^(local|private):') { $wrote.Add('$' + $v.VariablePath.UserPath) }
            }
        }
        foreach ($l in (Find-All $body ([System.Management.Automation.Language.ForEachStatementAst]))) { [void]$own.Add($l.Variable.VariablePath.UserPath) }
        foreach ($u in (Find-All $body ([System.Management.Automation.Language.UnaryExpressionAst]))) {
            if ($u.TokenKind -match 'PlusPlus|MinusMinus' -and $u.Child -is [System.Management.Automation.Language.VariableExpressionAst] -and -not $u.Child.VariablePath.IsUnqualified) {
                $wrote.Add('$' + $u.Child.VariablePath.UserPath)
            }
        }
        if ($wrote.Count) { $blockers.Add('writes global state: ' + ((@($wrote | Select-Object -Unique) | Select-Object -First 3) -join ', ')) }
        $outer = New-Object System.Collections.Generic.List[string]
        $self = New-Object System.Collections.Generic.List[string]
        $environment = New-Object System.Collections.Generic.List[string]
        foreach ($v in (Find-All $body ([System.Management.Automation.Language.VariableExpressionAst]))) {
            $path = $v.VariablePath
            $name = $path.UserPath
            if (-not $path.IsUnqualified) {
                if ($name -notmatch '^(local|private):') { $outer.Add('$' + $name) }
            } elseif ($K_SELF -contains $name) { $self.Add('$' + $name) }
            elseif ($K_ENVIRONMENT -contains $name) { $environment.Add('$' + $name) }
            elseif (-not $own.Contains($name) -and $K_AUTO -notcontains $name) { $outer.Add('$' + $name) }
        }
        if ($self.Count) { $blockers.Add('inspects its own call: ' + ((@($self | Select-Object -Unique) | Select-Object -First 3) -join ', ')); $wrappable = $false }
        if ($outer.Count) { $blockers.Add('uses global variables: ' + ((@($outer | Select-Object -Unique) | Select-Object -First 3) -join ', ')) }
        if ($environment.Count) { $blockers.Add('does I/O: reads ' + ((@($environment | Select-Object -Unique) | Select-Object -First 3) -join ', ')) }
        if (@(Find-All $body ([System.Management.Automation.Language.UsingExpressionAst])).Count) { $blockers.Add('uses global variables: $using:') }

        if ($helpers.Count) { $warnings.Add('calls ' + ((@($helpers) | Select-Object -First 3) -join ', ') + ' - they get ported together with it') }
        $typed = @($params | Where-Object { $_.StaticType -ne [object] }).Count
        if ($typed -lt $params.Count) { $warnings.Add('some parameters have no type, they are inferred from recorded calls') }

        $list = New-Object System.Collections.Generic.List[object]
        foreach ($p in $params) {
            $annotation = $null
            foreach ($a in $p.Attributes) { if ($a -is [System.Management.Automation.Language.TypeConstraintAst]) { $annotation = $a.TypeName.FullName } }
            $default = $null
            if ($p.DefaultValue) { $default = $p.DefaultValue.Extent.Text }
            $list.Add(@{ name = $p.Name.VariablePath.UserPath; annotation = $annotation; default = $default })
        }
        $out.Add(@{
            path = $path_; name = $f.Name; line = $f.Extent.StartLineNumber; end_line = $f.Extent.EndLineNumber
            params = $list.ToArray(); blockers = $blockers.ToArray(); warnings = $warnings.ToArray(); calls = $helpers.ToArray()
            wrappable = $wrappable; source = $f.Extent.Text
        })
    }
    $out
}

# names of every top-level function in the project, so a call into another file isn't taken for a program
$script:ALL = @()
$trees = @{}
foreach ($file in $files) {
    $tokens = $null; $errors = $null
    $tree = [System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
    if (-not $errors.Count) {
        $script:ALL += @($tree.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] } | ForEach-Object { $_.Name })
    }
}
$all = New-Object System.Collections.Generic.List[object]
foreach ($file in $files) {
    $path_ = $file
    foreach ($f in (Read-File $file)) { $all.Add($f) }
}
$json = if ($all.Count) { ConvertTo-Json -InputObject $all.ToArray() -Depth 6 -Compress } else { '[]' }
[IO.File]::WriteAllText($args[1], $json)
