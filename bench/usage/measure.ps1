param([Parameter(Mandatory)][string]$Samples, [Parameter(Mandatory)][string]$Runtime)
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
$baseline = (Get-Command bun.exe).Source
$script = Join-Path $PSScriptRoot 'baseline.ts'
function Measure-Usage([string]$Engine,[string]$File,[int]$Round) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $Runtime
    $info.Arguments = "`"$File`" --sample"
    if ($Engine -in 'rust4','bun4') { $info.Arguments += ' --parallel' }
    if ($Engine -in 'bun','bun4') {
        $info.FileName = $baseline
        $info.Arguments = "`"$script`" " + $info.Arguments
    }
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $p = [Diagnostics.Process]::Start($info)
    try {
        $line = $p.StandardOutput.ReadLineAsync()
        if (!$line.Wait(30000) -or !$line.Result) { throw "No result from $Engine" }
        $ms,$json = $line.Result -split ' ',2
        $cpu = $p.TotalProcessorTime.TotalMilliseconds
        Start-Sleep -Milliseconds 150
        $p.Refresh()
        $peak = $p.PeakWorkingSet64
        $resident = $p.WorkingSet64
        $p.StandardInput.Close()
        if (!$p.WaitForExit(5000) -or $p.ExitCode) { throw "Abnormal exit from $Engine" }
        $actual = $json | ConvertFrom-Json
        $expected = [IO.File]::ReadAllText("$File.expected") | ConvertFrom-Json
        if (($actual.PSObject.Properties.Name | Sort-Object) -join ',' -ne (($expected.PSObject.Properties.Name | Sort-Object) -join ',')) { throw 'Tool mismatch' }
        foreach ($key in $expected.PSObject.Properties.Name) {
            if (($actual.$key -join ',') -ne ($expected.$key -join ',')) { throw "Totals differ for $Engine $key in $File" }
        }
        [pscustomobject]@{sample=[IO.Path]::GetFileNameWithoutExtension($File);engine=$Engine;round=$Round;ms=[double]::Parse($ms,[cultureinfo]::InvariantCulture);cpu=$cpu;peakMiB=$peak/1MB;residentMiB=$resident/1MB}
    } finally {
        if (!$p.HasExited) { $p.Kill() }
        $p.Dispose()
    }
}
foreach ($name in @('100000','1000000','history','boundary')) {
    $file = Join-Path $Samples "$name.jsonl"
    if ($name -eq 'history' -and !(Test-Path -LiteralPath $file)) { continue }
    for ($i=0;$i -le 3;$i++) {
        $order = if ($i%2) { 'bun','rust','bun4','rust4' } else { 'rust4','bun4','rust','bun' }
        foreach ($engine in $order) { Measure-Usage $engine $file $i | ConvertTo-Json -Compress }
    }
}
