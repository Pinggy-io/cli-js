const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const {
  sandbox,
  runSubcommand,
  stripAnsi,
  startDaemon,
  stopDaemon,
} = require('../lib/framework.cjs');

// 0.5.0 to 0.5.6, and the Pinggy app up to 1.3.0, write only these fields. They serve the v1 routes.
const UNVERSIONED_FIELDS = ['pid', 'port', 'startedAt', 'host'];

// A real daemon whose daemon.json looks like one from 0.5.6: every command must use it.
async function expectUnversionedDaemonUsed() {
  const info = await startDaemon();
  try {
    const legacy = Object.fromEntries(UNVERSIONED_FIELDS.filter((key) => key in info).map((key) => [key, info[key]]));
    fs.writeFileSync(sandbox.daemonJsonPath(), JSON.stringify(legacy), 'utf-8');

    const ps = await runSubcommand(['ps']);
    const psOut = stripAnsi(ps.combined);
    if (ps.code !== 0 || /daemon IPC/.test(psOut)) {
      throw new Error(`ps should use a daemon.json with no ipcVersion; exit=${ps.code} out: ${psOut.slice(0, 400)}`);
    }
    const status = await runSubcommand(['daemon', 'status']);
    const statusOut = stripAnsi(status.combined);
    if (!/IPC:\s*v1\b/.test(statusOut) || /Warning:/.test(statusOut)) {
      throw new Error(`daemon status should show IPC v1 and no warning; got: ${statusOut.slice(0, 500)}`);
    }
  } finally {
    await stopDaemon();
  }
}

// A live PID whose daemon.json names IPC versions this build does not speak. Every daemon-facing command must
// refuse with the mismatch message and leave daemon.json alone.
module.exports = {
  name: 'daemon-ipc-mismatch',
  async run() {
    sandbox.reset();
    await expectUnversionedDaemonUsed();

    // A live process that is not a daemon. Its PID passes the liveness check.
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const dir = path.dirname(sandbox.daemonJsonPath());
    fs.mkdirSync(dir, { recursive: true });
    const writeInfo = (extra) => fs.writeFileSync(
      sandbox.daemonJsonPath(),
      JSON.stringify({ pid: holder.pid, port: 1, startedAt: new Date().toISOString(), ...extra }),
      'utf-8'
    );

    try {
      // Older build: speaks only a version below MIN_IPC_VERSION.
      writeInfo({ ipcVersion: 0 });
      const ps = await runSubcommand(['ps']);
      const psOut = stripAnsi(ps.combined);
      if (!/different Pinggy CLI version/i.test(psOut) || !/daemon IPC v0/.test(psOut)) {
        throw new Error(`ps did not report IPC mismatch for an older daemon; got: ${psOut.slice(0, 400)}`);
      }
      if (!/pinggy daemon restart/.test(psOut)) {
        throw new Error(`ps mismatch message lacks the fix hint; got: ${psOut.slice(0, 400)}`);
      }
      if (!fs.existsSync(sandbox.daemonJsonPath())) {
        throw new Error('daemon.json was removed although the daemon PID is alive');
      }

      // Newer build: explicit foreign version.
      writeInfo({ ipcVersion: 9999 });
      const start = await runSubcommand(['daemon', 'start']);
      const startOut = stripAnsi(start.combined);
      if (start.code === 0 || !/daemon IPC v9999/.test(startOut) || !/pinggy update/.test(startOut)) {
        throw new Error(`daemon start should fail on IPC mismatch; exit=${start.code} out: ${startOut.slice(0, 400)}`);
      }

      const status = await runSubcommand(['daemon', 'status']);
      const statusOut = stripAnsi(status.combined);
      if (!/IPC:\s*v9999/.test(statusOut) || !/Warning:/.test(statusOut)) {
        throw new Error(`daemon status should show IPC version and a mismatch warning; got: ${statusOut.slice(0, 500)}`);
      }

      // The Pinggy app owns this daemon: restart refuses before it reaches it, even with -f.
      writeInfo({ host: 'app' });
      const restart = await runSubcommand(['daemon', 'restart', '-f']);
      const restartOut = stripAnsi(restart.combined);
      if (restart.code === 0 || !/Restart the Pinggy app/.test(restartOut)) {
        throw new Error(`daemon restart should refuse an app daemon; exit=${restart.code} out: ${restartOut.slice(0, 400)}`);
      }
      if (!fs.existsSync(sandbox.daemonJsonPath())) {
        throw new Error('daemon.json was removed although restart refused the app daemon');
      }
    } finally {
      try { holder.kill('SIGKILL'); } catch {}
      try { fs.unlinkSync(sandbox.daemonJsonPath()); } catch {}
    }
  },
};
