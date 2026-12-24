// The browser of a Codex worker on Windows (see src/silka/worker-environment.mjs). Chrome cannot start its own
// sandbox inside the one of Codex. This starts the browser that browser.txt names without it, and takes it along
// when it ends: a test that kills "the browser" must not leave the real one behind.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

static class BrowserLauncher {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, uint size);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public long PerProcess, PerJob; public uint Flags; public UIntPtr MinSet, MaxSet; public uint Active;
    public UIntPtr Affinity; public uint Priority, Scheduling;
    public ulong Io1, Io2, Io3, Io4, Io5, Io6; public UIntPtr Memory1, Memory2, Memory3, Memory4;
  }
  const int ExtendedLimits = 9;
  const uint KillOnClose = 0x2000;

  static int Main() {
    // The arguments go on exactly as they came, with their quotes.
    string line = Environment.CommandLine;
    int end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
    string rest = end > 0 && end < line.Length ? line.Substring(end).Trim() : "";
    string browser = File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "browser.txt")).Trim();
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    Limits limits = new Limits();
    limits.Flags = KillOnClose;
    int size = Marshal.SizeOf(typeof(Limits));
    IntPtr memory = Marshal.AllocHGlobal(size);
    Marshal.StructureToPtr(limits, memory, false);
    SetInformationJobObject(job, ExtendedLimits, memory, (uint)size);
    // This program first, so that nothing the browser starts can be born outside the job.
    AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle);
    ProcessStartInfo start = new ProcessStartInfo(browser, "--no-sandbox " + rest);
    start.UseShellExecute = false;
    using (Process child = Process.Start(start)) {
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
