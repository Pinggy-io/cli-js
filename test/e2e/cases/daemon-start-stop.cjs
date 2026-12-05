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
    const info = await restartDaemon(['daemon', 'restart'], started.pid);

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
