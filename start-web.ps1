param([switch]$BuildOnly)
$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'web'
$runtime = if ($env:KADR_WEB_RUNTIME) { $env:KADR_WEB_RUNTIME } else { 'D:\KadrStudio\web-runtime' }
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
$node = if ($nodeCmd) { $nodeCmd.Source } else { 'D:\PinokioAI\bin\miniforge\node.exe' }
if (!(Test-Path -LiteralPath $node)) { throw 'Do uruchomienia studia potrzebny jest Node.js 22 lub nowszy.' }
$env:NEXT_TELEMETRY_DISABLED = '1'
$env:REMOTION_DISABLE_TELEMETRY = '1'
if ($BuildOnly) {
    if ([int]((& $node -p 'process.versions.node.split(".")[0]')) -lt 22) { throw 'Budowa wymaga Node.js 22 lub nowszego.' }
    $stage = if ($env:KADR_WEB_BUILD) { $env:KADR_WEB_BUILD } else { Join-Path $env:TEMP 'KadrStudio-web-build' }
    foreach ($dir in @($stage,$runtime)) {
        $drive = [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($dir)))
        if ($drive.AvailableFreeSpace -lt 1500MB) { throw 'Na dysku kompilacji i na dysku docelowym potrzeba po 1,5 GB wolnego miejsca.' }
        [System.IO.Directory]::CreateDirectory($dir) | Out-Null
        $probe = Join-Path $dir ('.zapis-' + [guid]::NewGuid().ToString('N'))
        [System.IO.File]::WriteAllText($probe,'OK')
        [System.IO.File]::Delete($probe)
    }
    $env:npm_config_cache = Join-Path $stage '.npm-cache'
    $env:npm_config_registry = 'https://registry.npmjs.org/'
    Write-Host "Publiczne npm, bez konta i opłat API. Kompilacja: $stage. Wersja użytkowa: $runtime."
    foreach ($item in Get-ChildItem -LiteralPath $source -Recurse -File -Force) {
        $rel = $item.FullName.Substring($source.Length + 1)
        if ($rel -match '(^|[\\/])(node_modules|\.next|\.git|\.env[^\\/]*)([\\/]|$)') { continue }
        $target = Join-Path $stage $rel
        [System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($target)) | Out-Null
        Copy-Item -LiteralPath $item.FullName -Destination $target
    }
    Push-Location $stage
    try {
        $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
        $cli = 'D:\PinokioAI\bin\miniforge\node_modules\npm\bin\npm-cli.js'
        $use = if (Test-Path 'package-lock.json') { 'ci' } else { 'install' }
        if ($npm) { & $npm.Source $use --no-audit --no-fund }
        elseif (Test-Path $cli) { & $node $cli $use --no-audit --no-fund }
        else { throw 'Brak npm. Wskaż lokalny Node.js 22+ z npm.' }
        if ($LASTEXITCODE) { throw 'Nie udało się przygotować pakietów.' }
        & $node 'node_modules/next/dist/bin/next' build --webpack
        if ($LASTEXITCODE) { throw 'Kompilacja produkcyjna nie powiodła się.' }
        & python (Join-Path $PSScriptRoot 'publish_web.py') $stage $runtime
        if ($LASTEXITCODE) { throw 'Nie udało się zapisać wersji użytkowej na dysku docelowym.' }
    } finally { Pop-Location }
    return
}
$pointer = Join-Path $runtime 'CURRENT'
if (!(Test-Path -LiteralPath $pointer)) { throw 'Brakuje przygotowanego studia. Uruchom start-web.ps1 -BuildOnly.' }
$version = (Get-Content -Raw -LiteralPath $pointer).Trim()
if ($version -notmatch '^[a-zA-Z0-9_-]{1,100}$') { throw 'Nieprawidłowy identyfikator wersji studia.' }
$release = Join-Path (Join-Path $runtime 'releases') $version
$server = Join-Path $release 'server.js'
if (!(Test-Path -LiteralPath $server)) { throw 'Niekompletna wersja studia. Uruchom start-web.ps1 -BuildOnly.' }
if (!$env:KADR_LLAMA_EXE -or !$env:KADR_LLM_MODEL) {
    Push-Location $PSScriptRoot
    try {
        $config = & python -c "import director,json; print(json.dumps([str(p) for p in director.find_runtime()]))" 2>$null
        if ($LASTEXITCODE -eq 0) {
            $paths = $config | ConvertFrom-Json
            $env:KADR_LLAMA_EXE = $paths[0]
            $env:KADR_LLM_MODEL = $paths[1]
        }
    } finally { Pop-Location }
}
$env:HOSTNAME = '127.0.0.1'
$env:PORT = '7877'
$env:NODE_ENV = 'production'
Push-Location $release
try { & $node $server } finally { Pop-Location }
