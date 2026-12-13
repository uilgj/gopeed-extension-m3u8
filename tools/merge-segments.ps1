<#
.SYNOPSIS
    把 segments 模式下载下来的 .ts 分片按顺序合并成一个视频文件（需要 ffmpeg）。

.DESCRIPTION
    segments 模式下 Gopeed 会把分片下载到 <任务名>/000.ts、001.ts ... 这样的目录里，
    本脚本用 ffmpeg 的 concat demuxer 把它们无损拼接（-c copy，很快，不重新编码）。
    如果分片是 fMP4（init.mp4 + 000.m4s），本脚本不适用，请直接用 native 模式。

.PARAMETER Dir
    存放 .ts 分片的目录。

.PARAMETER Out
    输出文件路径，默认是 <目录名>.mp4，放在目录的同级。

.PARAMETER Reencode
    分片参数不一致导致 -c copy 失败时加上这个开关，改为重新编码（慢，但兼容性好）。

.EXAMPLE
    .\tools\merge-segments.ps1 -Dir 'D:\Downloads\demo'

.EXAMPLE
    .\tools\merge-segments.ps1 -Dir 'D:\Downloads\demo' -Out 'D:\Downloads\demo.mp4' -Reencode
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Dir,

    [string]$Out,

    [switch]$Reencode
)

$ErrorActionPreference = 'Stop'

# ---------- 1. 校验目录 ----------
if (-not (Test-Path -LiteralPath $Dir -PathType Container)) {
    throw "目录不存在：$Dir"
}
$Dir = (Resolve-Path -LiteralPath $Dir).Path

$segments = Get-ChildItem -LiteralPath $Dir -File |
    Where-Object { $_.Extension -in '.ts', '.m2ts' } |
    Sort-Object Name

if ($segments.Count -eq 0) {
    throw "目录里没有 .ts 分片：$Dir"
}
Write-Host "找到 $($segments.Count) 个分片。"

# ---------- 2. 找 ffmpeg ----------
$ffmpeg = (Get-Command ffmpeg -ErrorAction SilentlyContinue).Source
if (-not $ffmpeg) {
    foreach ($candidate in @('E:\ffmpeg\bin\ffmpeg.exe', 'C:\ffmpeg\bin\ffmpeg.exe')) {
        if (Test-Path -LiteralPath $candidate) { $ffmpeg = $candidate; break }
    }
}
if (-not $ffmpeg) {
    throw '找不到 ffmpeg.exe，请先安装 ffmpeg 并加入 PATH。'
}

# ---------- 3. 生成 concat 列表 ----------
if (-not $Out) {
    $Out = Join-Path (Split-Path -Parent $Dir) ((Split-Path -Leaf $Dir) + '.mp4')
}
$Out = [System.IO.Path]::GetFullPath($Out)

$listFile = Join-Path ([System.IO.Path]::GetTempPath()) ('dsh-concat-' + [guid]::NewGuid().ToString('N') + '.txt')
$lines = @(foreach ($f in $segments) {
    "file '" + ($f.FullName -replace '\\', '/').Replace("'", "'\''") + "'"
})
# 必须是无 BOM 的 UTF-8，否则 ffmpeg 的 concat demuxer 可能读不出第一行
[System.IO.File]::WriteAllLines($listFile, [string[]]$lines, (New-Object System.Text.UTF8Encoding($false)))

try {
    # ---------- 4. 合并 ----------
    $ffArgs = @('-hide_banner', '-loglevel', 'warning', '-y', '-f', 'concat', '-safe', '0', '-i', $listFile)
    if ($Reencode) {
        $ffArgs += @('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '192k')
    }
    else {
        $ffArgs += @('-c', 'copy')
    }
    $ffArgs += $Out

    Write-Host "开始合并 -> $Out"
    & $ffmpeg @ffArgs
    if ($LASTEXITCODE -ne 0) {
        throw "ffmpeg 退出码 $LASTEXITCODE。如果提示码流参数不一致，加上 -Reencode 重试。"
    }
    Write-Host "完成：$Out"
}
finally {
    Remove-Item -LiteralPath $listFile -ErrorAction SilentlyContinue
}
