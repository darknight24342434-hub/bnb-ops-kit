param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('urgent', 'info')]
    [string]$Level,

    [Parameter(Mandatory = $true)]
    [string]$Msg,

    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PyScript = Join-Path $ScriptDir 'notify.py'
$PythonExe = if ($env:BNB_PYTHON_EXE) { $env:BNB_PYTHON_EXE } else { 'python' }

$argsList = @($PyScript, '--level', $Level, '--message', $Msg)
if ($DryRun) { $argsList += '--dry-run' }

& $PythonExe @argsList
exit $LASTEXITCODE
