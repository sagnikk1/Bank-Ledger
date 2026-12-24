param(
    [int[]]$LoadLevels = @(1, 5, 10),
    [int]$DurationSeconds = 20
)

$ErrorActionPreference = "Stop"
$composeFile = Join-Path $PSScriptRoot "compose.yaml"
$resultsRoot = Join-Path $PSScriptRoot "results"
$baseUrl = "http://127.0.0.1:3200"
$project = "backend-ledger-phase5a-benchmark"
$dockerPath = (Get-Command docker -ErrorAction Stop).Source
$k6Path = (Get-Command k6 -ErrorAction Stop).Source
$runId = "$(Get-Date -Format 'yyyyMMdd-HHmmss')-$([guid]::NewGuid().ToString('N').Substring(0,8))"
$databaseName = "backend_ledger_benchmark_$($runId -replace '[^a-zA-Z0-9_-]', '')_test"
$env:BENCHMARK_RUN_ID = $runId
$env:BENCHMARK_DB_NAME = $databaseName
$failed = [System.Collections.Generic.List[string]]::new()
$resourceJob = $null

foreach ($tool in @("docker", "k6")) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "$tool is required. Install Docker Desktop (Compose v2) and k6, then rerun. No benchmark services or databases were modified."
    }
}
if ($DurationSeconds -lt 5 -or $DurationSeconds -gt 600) { throw "DurationSeconds must be from 5 to 600" }
if (-not $LoadLevels.Count -or ($LoadLevels | Where-Object { $_ -lt 1 -or $_ -gt 100 }).Count) { throw "Load levels must be between 1 and 100 VUs" }

New-Item -ItemType Directory -Force -Path $resultsRoot | Out-Null
$runDir = Join-Path $resultsRoot $runId
New-Item -ItemType Directory -Path $runDir | Out-Null

function Invoke-ExternalProcess([string]$FilePath, [string[]]$Arguments) {
    # Start-Process redirects child streams to files. Capturing native stderr through
    # PowerShell's 2>&1 can turn ordinary Docker progress output into a terminating
    # NativeCommandError in Windows PowerShell 5.1 when ErrorActionPreference is Stop.
    foreach ($argument in $Arguments) {
        if ($argument.Contains('"')) { throw "External process argument unexpectedly contains a quote" }
    }
    $argumentLine = (($Arguments | ForEach-Object { '"' + $_ + '"' }) -join ' ')
    $temporaryPrefix = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString("N"))
    $stdoutPath = "$temporaryPrefix.stdout"
    $stderrPath = "$temporaryPrefix.stderr"
    try {
        $process = Start-Process -FilePath $FilePath -ArgumentList $argumentLine -Wait -PassThru -NoNewWindow `
            -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath
        $stdout = if (Test-Path -LiteralPath $stdoutPath) { Get-Content -LiteralPath $stdoutPath -Raw } else { "" }
        $stderr = if (Test-Path -LiteralPath $stderrPath) { Get-Content -LiteralPath $stderrPath -Raw } else { "" }
        return [pscustomobject]@{ ExitCode = $process.ExitCode; StdOut = [string]$stdout; StdErr = [string]$stderr }
    } finally {
        Remove-Item -LiteralPath $stdoutPath, $stderrPath -Force -ErrorAction SilentlyContinue
    }
}

function Show-ExternalOutput($Result) {
    if (-not [string]::IsNullOrWhiteSpace($Result.StdOut)) { Write-Host $Result.StdOut.TrimEnd() }
    if (-not [string]::IsNullOrWhiteSpace($Result.StdErr)) { Write-Host $Result.StdErr.TrimEnd() }
}

function Invoke-Compose([string[]]$Arguments, [switch]$AllowFailure) {
    $fullArguments = @("compose", "--project-name", $project, "--file", $composeFile) + $Arguments
    $result = Invoke-ExternalProcess -FilePath $dockerPath -Arguments $fullArguments
    Show-ExternalOutput $result
    if ($result.ExitCode -ne 0 -and -not $AllowFailure) { throw "docker compose failed: $($Arguments -join ' ') (exit $($result.ExitCode))" }
    return $result.ExitCode
}

function Invoke-K6([string[]]$Arguments, [string]$Label) {
    $result = Invoke-ExternalProcess -FilePath $k6Path -Arguments (@("run") + $Arguments)
    Show-ExternalOutput $result
    if ($result.ExitCode -ne 0) { $failed.Add($Label) }
    return $result.ExitCode
}

$processorName = "unavailable"
$physicalMemoryBytes = $null
try { $processorName = Get-CimInstance Win32_Processor | Select-Object -First 1 -ExpandProperty Name } catch {}
try { $physicalMemoryBytes = [int64](Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory } catch {}

$metadata = [ordered]@{
    runId = $runId
    startedAt = (Get-Date).ToUniversalTime().ToString("o")
    host = [ordered]@{
        os = [System.Runtime.InteropServices.RuntimeInformation]::OSDescription
        processorCount = [Environment]::ProcessorCount
        processor = $processorName
        physicalMemoryBytes = $physicalMemoryBytes
    }
    deployment = [ordered]@{ api = $baseUrl; mongoImage = "mongo:7.0"; redisImage = "redis:7-alpine"; nodeImage = "node:22-alpine"; database = $databaseName; workers = 8 }
    workload = [ordered]@{ vus = $LoadLevels; durationSeconds = $DurationSeconds; readMix = "balance plus ledger first/next page"; transactionAmountRupees = 100 }
    tools = [ordered]@{
        docker = (Invoke-ExternalProcess -FilePath $dockerPath -Arguments @("--version")).StdOut.Trim()
        compose = (Invoke-ExternalProcess -FilePath $dockerPath -Arguments @("compose", "version")).StdOut.Trim()
        k6 = (Invoke-ExternalProcess -FilePath $k6Path -Arguments @("version")).StdOut.Trim()
    }
}

try {
    Invoke-Compose @("up", "--detach", "--build", "--wait", "api") | Out-Null
    $redisAvailable = (Invoke-Compose @("up", "--detach", "--wait", "redis", "outbox-dispatcher", "notification-worker") -AllowFailure) -eq 0
    if (-not $redisAvailable) { Write-Warning "Redis/worker startup failed. HTTP and financial workloads will continue; queue benchmarks will be recorded as skipped." }

    $ready = $false
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        try {
            $response = Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/health/ready" -TimeoutSec 2
            if ($response.StatusCode -eq 200) { $ready = $true; break }
        } catch { Start-Sleep -Seconds 1 }
    }
    if (-not $ready) { throw "Benchmark API did not become ready at $baseUrl/health/ready" }

    $resourceJob = Start-Job -ArgumentList $project, $composeFile -ScriptBlock {
        param($composeProject, $composePath)
        while ($true) {
            $ids = & docker compose --project-name $composeProject --file $composePath ps --quiet
            if ($ids) {
                $stamp = [DateTime]::UtcNow.ToString("o")
                & docker stats --no-stream --format "$stamp,{{.Name}},{{.CPUPerc}},{{.MemUsage}},{{.MemPerc}}" $ids
            }
            Start-Sleep -Seconds 5
        }
    }

    $env:BENCHMARK_RUN_ID = $runId
    Invoke-Compose @("run", "--rm", "--no-deps", "benchmark-tools", "node", "benchmarks/seed.js") | Out-Null
    $stateFile = Join-Path $resultsRoot "state-$runId.json"
    if (-not (Test-Path $stateFile)) { throw "Seeder did not create benchmark state file $stateFile" }
    $stateFile = $stateFile.Replace("\", "/")
    $metadata.seeder = "completed"
    $metadata.apiHealth = (Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/health/components").Content | ConvertFrom-Json

    $warmupDir = Join-Path $runDir "warmup"
    New-Item -ItemType Directory -Force -Path $warmupDir | Out-Null
    Invoke-K6 @("--out", "json=$(Join-Path $warmupDir 'raw.json')", "--summary-export", (Join-Path $warmupDir "summary.json"),
        "-e", "BASE_URL=$baseUrl", "-e", "BENCHMARK_STATE_FILE=$stateFile", "-e", "BENCHMARK_VUS=1", "-e", "BENCHMARK_DURATION=10s",
        (Join-Path $PSScriptRoot "k6/read-workload.js")) "warmup" | Out-Null

    $readDir = Join-Path $runDir "read"
    New-Item -ItemType Directory -Force -Path $readDir | Out-Null
    foreach ($vus in $LoadLevels) {
        $label = "vus-$vus"
        Invoke-K6 @("--out", "json=$(Join-Path $readDir "$label.raw.json")", "--summary-export", (Join-Path $readDir "$label.summary.json"),
            "-e", "BASE_URL=$baseUrl", "-e", "BENCHMARK_STATE_FILE=$stateFile", "-e", "BENCHMARK_VUS=$vus", "-e", "BENCHMARK_DURATION=${DurationSeconds}s",
            (Join-Path $PSScriptRoot "k6/read-workload.js")) "read-$label" | Out-Null
    }

    $financialDir = Join-Path $runDir "financial"
    New-Item -ItemType Directory -Force -Path $financialDir | Out-Null
    foreach ($mode in @("transfer", "idempotency", "contended", "reversal")) {
        foreach ($vus in $LoadLevels) {
            $label = "$mode-vus-$vus"
            Invoke-K6 @("--out", "json=$(Join-Path $financialDir "$label.raw.json")", "--summary-export", (Join-Path $financialDir "$label.summary.json"),
                "-e", "BASE_URL=$baseUrl", "-e", "BENCHMARK_STATE_FILE=$stateFile", "-e", "BENCHMARK_VUS=$vus", "-e", "BENCHMARK_DURATION=${DurationSeconds}s", "-e", "BENCHMARK_MODE=$mode", "-e", "BENCHMARK_EXECUTION_ID=$label",
                (Join-Path $PSScriptRoot "k6/financial-workload.js")) $label | Out-Null

            $env:BENCHMARK_LABEL = $label
            $verificationPath = Join-Path $resultsRoot "verification-$runId-$label.json"
            $verifyCode = Invoke-Compose @("run", "--rm", "--no-deps", "benchmark-tools", "node", "benchmarks/verify.js") -AllowFailure
            if ($verifyCode -ne 0) { $failed.Add("verify-$label") }
            if (-not (Test-Path $verificationPath)) { $failed.Add("missing-verify-$label") }
        }
    }

    if ($redisAvailable) {
        $env:BENCHMARK_LABEL = "queue"
        $queueCode = Invoke-Compose @("run", "--rm", "--no-deps", "benchmark-tools", "node", "benchmarks/queue-measure.js") -AllowFailure
        if ($queueCode -ne 0) { $failed.Add("queue-drain") }
        $retryCode = Invoke-Compose @("run", "--rm", "--no-deps", "benchmark-tools", "node", "benchmarks/queue-retry-check.js") -AllowFailure
        if ($retryCode -ne 0) { $failed.Add("queue-retry") }
    } else {
        @{ runId = $runId; status = "SKIPPED"; reason = "Redis/worker services did not become ready" } |
            ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $runDir "queue-skipped.json")
    }

    $metadata.finishedAt = (Get-Date).ToUniversalTime().ToString("o")
    $metadata.failedChecks = @($failed)
    $metadata | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 (Join-Path $runDir "metadata.json")
    $resourceOutputPath = Join-Path $runDir "container-resources.csv"
    if ($resourceJob) {
        Stop-Job $resourceJob -ErrorAction SilentlyContinue
        Receive-Job $resourceJob -ErrorAction SilentlyContinue | Set-Content -Encoding utf8 $resourceOutputPath
        Remove-Job $resourceJob -Force -ErrorAction SilentlyContinue
        $resourceJob = $null
    }
    Write-Host "Benchmark run $runId finished. Raw k6 output, summaries, metadata and financial checks: $runDir"
    if ($failed.Count) { throw "Some workload or correctness checks failed: $($failed -join ', ')" }
} finally {
    if ($resourceJob) {
        Stop-Job $resourceJob -ErrorAction SilentlyContinue
        Receive-Job $resourceJob -ErrorAction SilentlyContinue | Set-Content -Encoding utf8 (Join-Path $runDir "container-resources.csv")
        Remove-Job $resourceJob -Force -ErrorAction SilentlyContinue
    }
    Remove-Item Env:BENCHMARK_RUN_ID -ErrorAction SilentlyContinue
    Remove-Item Env:BENCHMARK_LABEL -ErrorAction SilentlyContinue
    Remove-Item Env:BENCHMARK_DB_NAME -ErrorAction SilentlyContinue
}
