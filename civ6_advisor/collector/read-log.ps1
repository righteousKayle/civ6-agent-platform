$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class LogFile {
    [StructLayout(LayoutKind.Sequential)]
    private struct Information {
        public uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh;
        public uint WriteLow, WriteHigh, Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out Information info);

    public static string Identity(SafeFileHandle file) {
        Information info;
        if (!GetFileInformationByHandle(file, out info))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        return String.Format("{0:x8}{1:x8}{2:x8}:{3:x8}{4:x8}",
            info.Volume, info.IndexHigh, info.IndexLow, info.CreationHigh, info.CreationLow);
    }
}
'@

$checkpoint = [Console]::In.ReadToEnd() | ConvertFrom-Json
$log = if ($checkpoint.log_path) { [string]$checkpoint.log_path } else { Join-Path $env:LOCALAPPDATA "Firaxis Games\Sid Meier's Civilization VI\Logs\Lua.log" }
$chunkSize = if ($checkpoint.chunk_size -and [int]$checkpoint.chunk_size -gt 0) { [int]$checkpoint.chunk_size } else { 262144 }
$sharing = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
$stream = [IO.File]::Open($log, 'Open', 'Read', $sharing)
try {
    $reader = [IO.BinaryReader]::new($stream)
    $identity = [LogFile]::Identity($stream.SafeFileHandle)
    $offset = 0L
    $reset = $true
    if ($checkpoint.identity -eq $identity -and $checkpoint.offset -le $stream.Length) {
        $anchor = [Convert]::FromBase64String($checkpoint.anchor)
        $stream.Position = $checkpoint.offset - $anchor.Length
        $read = [Convert]::ToBase64String($reader.ReadBytes($anchor.Length))
        if ($read -ceq $checkpoint.anchor) {
            $offset = $checkpoint.offset
            $reset = $false
        }
    }

    $stream.Position = $offset
    $data = [Convert]::ToBase64String($reader.ReadBytes($chunkSize))
    $response = @{identity = $identity; offset = $offset; reset = $reset; data = $data}
    [Console]::WriteLine(($response | ConvertTo-Json -Compress))
} finally {
    $stream.Dispose()
}
