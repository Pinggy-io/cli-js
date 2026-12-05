const {
  sandbox,
  runSubcommand,
  startDaemon,
  stopDaemon,
  restartDaemon,
  expectRestartRefused,
  ipcRequest,
  withEcho,
  waitForTunnelByName,
} = require('../lib/framework.cjs');

// `daemon restart` is a stop then a start. With tunnels running and no terminal it refuses without -f. With -f the
// auto-start tunnel starts again under the same config, and a detached tunnel that is not auto-start stays stopped.
const AUTO = 'rst-auto';
const PLAIN = 'rst-plain';

async function run(args, options) {
  const res = await runSubcommand(args, options);
  if (res.code !== 0) throw new Error(`${args.join(' ')} exit=${res.code}: ${res.combined.slice(0, 600)}`);
  return res;
}

async function listedNames() {
  const list = await ipcRequest('GET', '/tunnels');
  return Array.isArray(list.json) ? list.json.map((t) => t.tunnelconfig && t.tunnelconfig.name) : [];
}

async function startTunnels(port) {
  await run(['config', 'save', AUTO, '-l', String(port)]);
  await run(['config', 'auto', AUTO]);
  await run(['config', 'save', PLAIN, '-l', String(port)]);
  await run(['start', AUTO, '-b'], { timeoutMs: 60000 });
  await run(['start', PLAIN, '-b'], { timeoutMs: 60000 });
  const auto = await waitForTunnelByName(AUTO, { maxMs: 30000 });
  if (!auto || !(await waitForTunnelByName(PLAIN, { maxMs: 30000 }))) {
    throw new Error(`both tunnels should run before the restart: ${JSON.stringify(await listedNames())}`);
  }
  return auto.tunnelconfig.configId;
}

async function expectOnlyAutoStartBack(autoConfigId) {
  const auto = await waitForTunnelByName(AUTO, { maxMs: 30000 });
  if (!auto) throw new Error(`auto-start tunnel "${AUTO}" did not start again after the restart`);
  if (auto.tunnelconfig.configId !== autoConfigId) {
    throw new Error(`configId changed: ${autoConfigId} -> ${auto.tunnelconfig.configId}`);
  }
  if ((await listedNames()).includes(PLAIN)) {
    throw new Error(`detached tunnel "${PLAIN}" is not auto-start and should stay stopped`);
  }
}

module.exports = {
  name: 'daemon-restart',
  suite: 'full',
  async run() {
    sandbox.reset();
    await withEcho('http', async (echo) => {
      const before = await startDaemon();
      try {
        const autoConfigId = await startTunnels(echo.port);
        await expectRestartRefused();
        await restartDaemon(['daemon', 'restart', '-f'], before.pid);
        await expectOnlyAutoStartBack(autoConfigId);
      } finally {
        await stopDaemon();
      }
    });
  },
};
