const fs = require('fs');
const {
  sandbox,
  runSubcommand,
  startDaemon,
  stopDaemon,
  restartDaemon,
  readDaemonInfo,
  waitForDaemonInfo,
  ipcRequest,
  isPidAlive,
  sleep,
} = require('../lib/framework.cjs');

// `-h` prints the help and a word after the verb is refused. Neither touches the daemon.
async function expectNoActionOnHelpOrName(pid) {
  const help = await runSubcommand(['daemon', 'restart', '--help']);
  if (help.code !== 0 || !/restart \[-f\]/.test(help.combined)) {
    throw new Error(`daemon restart --help should print the help; exit=${help.code}: ${help.combined.slice(0, 400)}`);
  }
  const named = await runSubcommand(['daemon', 'stop', 'api']);
  if (named.code === 0 || !/pinggy stop api/.test(named.combined)) {
    throw new Error(`daemon stop api should be refused; exit=${named.code}: ${named.combined.slice(0, 400)}`);
  }
  const info = readDaemonInfo();
  if (!info || info.pid !== pid || !isPidAlive(pid)) {
    throw new Error(`--help or a name changed the daemon: ${JSON.stringify(info)}`);
  }
}

// In a device terminal the daemon opened, restart hands off to a detached `daemon restart -f`, whose output goes to
// daemon.log. The variable stands in for that terminal.
async function restartFromDeviceTerminal(pid) {
  const info = await restartDaemon(['daemon', 'restart', '-f'], pid, {
    env: { PINGGY_TERMINAL_HOST_PID: String(pid) },
    reported: /in the background/,
  });
  // The helper prints once its next poll of daemon.json finds the new daemon, which can be after this case does.
  const reported = new RegExp(`Daemon restarted\\. PID ${info.pid}`);
  for (let i = 0; i < 30 && !reported.test(fs.readFileSync(sandbox.daemonLogPath(), 'utf-8')); i++) await sleep(100);
  if (!reported.test(fs.readFileSync(sandbox.daemonLogPath(), 'utf-8'))) {
    throw new Error(`daemon.log does not show the background restart of PID ${info.pid}`);
  }
  return info;
}

// With no daemon, `daemon restart` has nothing to stop and starts one.
async function restartWithNoDaemon() {
  const res = await runSubcommand(['daemon', 'restart'], { timeoutMs: 20000 });
  if (res.code !== 0 || !/No daemon is running/.test(res.combined)) {
    throw new Error(`daemon restart with no daemon should start one; exit=${res.code}: ${res.combined.slice(0, 400)}`);
  }
  if (!(await waitForDaemonInfo(8000))) throw new Error('daemon restart with no daemon started none');
  const stop = await stopDaemon();
  if (!stop.ok) throw new Error(`daemon stop after the restart did not succeed: ${JSON.stringify(stop)}`);
}

module.exports = {
  name: 'daemon-start-stop',
  async run() {
    sandbox.reset();

    const started = await startDaemon();
    if (!started || !started.pid || !started.port) {
      throw new Error(`daemon start did not return valid info: ${JSON.stringify(started)}`);
    }

    // Nothing runs in the daemon, so restart asks nothing, although the runner gives it no terminal.
    const restarted = await restartDaemon(['daemon', 'restart'], started.pid);
    await expectNoActionOnHelpOrName(restarted.pid);
    const info = await restartFromDeviceTerminal(restarted.pid);

    const onDisk = readDaemonInfo();
    if (!onDisk || onDisk.pid !== info.pid || onDisk.port !== info.port) {
      throw new Error(`daemon.json content mismatch: ${JSON.stringify(onDisk)} vs ${JSON.stringify(info)}`);
    }

    if (!isPidAlive(info.pid)) {
      throw new Error(`daemon PID ${info.pid} is not alive after restart`);
    }

    const ping = await ipcRequest('GET', '/ping');
    if (ping.status !== 200 || !ping.json || ping.json.pid !== info.pid) {
      throw new Error(`ping mismatch: status=${ping.status} body=${ping.text.slice(0, 200)}`);
    }

    const stop = await stopDaemon();
    if (!stop.ok) {
      throw new Error(`daemon stop did not succeed: ${JSON.stringify(stop)}`);
    }

    if (fs.existsSync(sandbox.daemonJsonPath())) {
      throw new Error(`daemon.json still exists after stop`);
    }

    let stillAlive = false;
    for (let i = 0; i < 30; i++) {
      if (!isPidAlive(info.pid)) break;
      await sleep(100);
      if (i === 29) stillAlive = true;
    }
    if (stillAlive) {
      throw new Error(`daemon PID ${info.pid} still alive 3s after stop`);
    }

    await restartWithNoDaemon();
  },
};
