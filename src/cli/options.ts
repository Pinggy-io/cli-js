export const cliOptions = {
  // SSH-like options
  R: { type: 'string' as const, multiple: true, description: 'Local port. Eg. -R0:localhost:3000 will forward tunnel connections to local port 3000.' },
  L: { type: 'string' as const, multiple: true, description: 'Web Debugger address. Eg. -L4300:localhost:4300 will start web debugger on port 4300.' },
  o: { type: 'string' as const, multiple: true, description: 'Options', hidden: true },
  'server-port': { type: 'string' as const, short: 'p', description: 'Pinggy server port. Default: 443' },

  v4: { type: 'boolean' as const, short: '4', description: 'IPv4 only', hidden: true },
  v6: { type: 'boolean' as const, short: '6', description: 'IPv6 only', hidden: true },

  // These options appear in the ssh command, but we ignore it in CLI
  t: { type: 'boolean' as const, description: 'hidden', hidden: true },
  T: { type: 'boolean' as const, description: 'hidden', hidden: true },
  n: { type: 'boolean' as const, description: 'hidden', hidden: true },
  N: { type: 'boolean' as const, description: 'hidden', hidden: true },

  // Better options
  type: { type: 'string' as const, description: 'Type of the connection. Eg. --type tcp' },
  localport: { type: 'string' as const, short: 'l', description: 'Takes input as [protocol:][host:]port. Eg. --localport https://localhost:8000 OR -l 3000' },
  debugger: { type: 'string' as const, short: 'd', description: 'Port for web debugger. Eg. --debugger 4300 OR -d 4300' },
  token: { type: 'string' as const, description: 'Token for authentication. Eg. --token TOKEN_VALUE' },
  force: { type: 'boolean' as const, short: 'f', description: 'Forcefully close existing tunnels and establish a new tunnel' },
  follow: { type: 'boolean' as const, description: 'Follow log output (stream new lines as they appear)' },

  // Logging options (CLI overrides env)
  loglevel: { type: 'string' as const, description: 'Logging level: ERROR, INFO, DEBUG. Overrides PINGGY_LOG_LEVEL environment variable' },
  logfile: { type: 'string' as const, description: 'Path to log file. Overrides PINGGY_LOG_FILE environment variable' },
  v: { type: 'boolean' as const, description: 'Print logs to stdout for Cli. Overrides PINGGY_LOG_STDOUT environment variable' },
  vv: { type: 'boolean' as const, description: 'Enable detailed logging for the Node.js SDK and Libpinggy, including both info and debug level logs.' },
  vvv: { type: 'boolean' as const, description: 'Enable all logs from Cli, SDK and internal components.' },

  "no-autoreconnect": { type: 'boolean' as const, short: 'a', description: 'Disable auto reconnection on failure (enabled by default).' },


  // Save and load config (legacy file-based)
  saveconf: { type: 'string' as const, description: 'Create the configuration file based on the options provided here' },
  conf: { type: 'string' as const, description: 'Use the configuration file as base. Other options will be used to override this file' },

  // Used by `pinggy config save` and `buildAndStartTunnel` save flow
  save: { type: 'boolean' as const, short: 's', description: 'Save the tunnel config (use with config save or -l)', hidden: true },
  name: { type: 'string' as const, description: 'Name for the tunnel config', hidden: true },
  auto: { type: 'boolean' as const, description: 'Mark tunnel config for auto-start', hidden: true },

  // File server
  serve: { type: 'string' as const, description: 'Start a webserver to serve files from the specified path. Eg --serve /path/to/files' },

  // Remote Control
  'remote-management': { type: 'string' as const, description: 'Enable remote management of tunnels with token. Eg. --remote-management API_KEY' },
  manage: { type: 'string' as const, description: 'Provide a server address to manage tunnels. Eg --manage dashboard.pinggy.io' },
  noTui: { type: 'boolean' as const, description: 'Disable TUI in remote management mode' },
  notui: { type: 'boolean' as const, description: 'hidden', hidden: true },
  // Background mode (run tunnel in background via daemon)
  b: { type: 'boolean' as const, description: 'Run tunnel in background via daemon. CLI exits after tunnel starts.' },
  all: { type: 'boolean' as const, description: 'Start all auto-start tunnels' },
  // `pinggy device login` and `connect` only. Their agent runs in the daemon unless this is set.
  foreground: { type: 'boolean' as const, description: 'Run the device agent in this terminal', hidden: true },
  // `pinggy device login`, `connect` and `start` only: on or off, the answer to the file access question.
  files: { type: 'string' as const, description: 'Allow file access from the dashboard: on or off', hidden: true },

  // `pinggy update` only.
  check: { type: 'boolean' as const, description: 'Print the latest version and change nothing', hidden: true },
  rollback: { type: 'boolean' as const, description: 'Go back to the previous version', hidden: true },

  // Internal daemon child marker
  '_daemon-child': { type: 'boolean' as const, description: 'Internal: daemon child process marker', hidden: true },
  // Internal: the detached process that checks for a release and installs it.
  '_update-child': { type: 'boolean' as const, description: 'Internal: background updater marker', hidden: true },
  // Internal: prints MIN_IPC_VERSION, so an updater can tell whether a downloaded binary accepts a running daemon.
  '_ipc-version': { type: 'boolean' as const, description: 'Internal: print the IPC protocol version', hidden: true },

  // Misc
  version: { type: 'boolean' as const, description: 'Print version' },

  // Help
  help: { type: 'boolean' as const, short: 'h', description: 'Show this help message' },
} as const;

export type CliOptions = typeof cliOptions;
