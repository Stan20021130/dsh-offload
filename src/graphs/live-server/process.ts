import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

// A Windows job owns descendants even if their immediate launcher exits first.
// The foreground PowerShell wrapper holds the only job handle for its lifetime.
const windowsCommand = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
public static class LiveServerJob {
  [StructLayout(LayoutKind.Sequential)]
  struct Basic {
    public long processTime, jobTime;
    public uint flags;
    public UIntPtr minWorkingSet, maxWorkingSet;
    public uint activeLimit;
    public UIntPtr affinity;
    public uint priority, scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Limits {
    public Basic basic;
    public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
    public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
  }
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Limits info, uint size);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  public static void OwnChildren() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    var limits = new Limits();
    limits.basic.flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits))
        || !AssignProcessToJobObject(job, new IntPtr(-1)))
      throw new Win32Exception(Marshal.GetLastWin32Error());
  }
  public static int RunCmd(string command) {
    var start = new ProcessStartInfo();
    start.FileName = Environment.GetEnvironmentVariable("ComSpec");
    start.Arguments = "/d /s /c " + '"' + command + '"';
    start.UseShellExecute = false;
    start.CreateNoWindow = true;
    start.RedirectStandardOutput = true;
    start.RedirectStandardError = true;
    using (var shell = Process.Start(start)) {
      var output = shell.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
      var errors = shell.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
      shell.WaitForExit();
      Task.WaitAll(new[] { output, errors }, 500);
      return shell.ExitCode;
    }
  }
}
'@
[LiveServerJob]::OwnChildren()
$command = $env:DSH_LIVE_COMMAND
$powershell = $env:DSH_LIVE_POWERSHELL -eq '1'
Remove-Item Env:\\DSH_LIVE_COMMAND
Remove-Item Env:\\DSH_LIVE_POWERSHELL
if ($powershell) {
  $global:LASTEXITCODE = 0
  & ([ScriptBlock]::Create($command))
  exit $LASTEXITCODE
}
exit ([LiveServerJob]::RunCmd($command))
`
const encodedCommand = Buffer.from(windowsCommand, 'utf16le').toString('base64')
const LOG_CHARS = 32_000
const POWERSHELL_SYNTAX = /\b(?:Select-Object|Select-String|Where-Object|ForEach-Object|Get-Content|Get-ChildItem|Out-String|Write-Output|Set-Location|Remove-Item)\b|\$LASTEXITCODE\b|\$env:/i

interface ManagedCommand {
  readonly stopped: AbortSignal
  readonly closed: Promise<void>
  readonly exitCode: number | null
  readonly log: string
  readonly truncated: boolean
  readonly logLength: number
  logSince(offset: number): string
  stop(): Promise<boolean>
}

export function startManagedCommand(command: string, cwd: string, env: NodeJS.ProcessEnv): ManagedCommand {
  const windows = process.platform === 'win32'
  const child = spawn(
    windows ? 'powershell.exe' : '/bin/sh',
    windows ? ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encodedCommand] : ['-c', command],
    {
      cwd, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: windows ? { ...env, DSH_LIVE_COMMAND: command, DSH_LIVE_POWERSHELL: POWERSHELL_SYNTAX.test(command) ? '1' : '0' } : env,
    },
  )
  let log = ''
  let logLength = 0
  const collect = (value: string) => {
    logLength += value.length
    log = (log + value).slice(-LOG_CHARS)
  }
  child.stdout.setEncoding('utf8').on('data', collect)
  child.stderr.setEncoding('utf8').on('data', collect)
  const stopped = new AbortController()
  let exitCode: number | null = null
  child.once('error', (error) => {
    collect(error.message)
    stopped.abort(error)
  })
  child.once('exit', (code, signal) => {
    exitCode = code
    stopped.abort(new Error(`Process exited (${code ?? signal}).`))
  })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))

  return {
    stopped: stopped.signal,
    closed,
    get exitCode() { return exitCode },
    get log() { return log.trim() },
    get truncated() { return logLength > LOG_CHARS },
    get logLength() { return logLength },
    logSince(offset) { return log.slice(Math.max(0, offset - (logLength - log.length))).trim() },
    async stop() {
      try {
        if (windows) {
          if (!stopped.signal.aborted) child.kill()
        } else if (child.pid) {
          process.kill(-child.pid, 'SIGKILL')
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false
      }
      return Promise.race([closed.then(() => true), delay(2_000, false, { ref: false })])
    },
  }
}
