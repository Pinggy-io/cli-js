/**
 * Every shell a device terminal opens carries the PID of the pinggy process that opened it. That process kills the
 * shell when it stops, and its exit ends the terminal. So a command run in the shell can tell that stopping that
 * process ends the command too: `pinggy daemon restart` reads it.
 */
export const TERMINAL_HOST_PID_VARIABLE = "PINGGY_TERMINAL_HOST_PID";

/** `base` with the variable set to `hostPid`, for a shell this process opens. */
export function shellEnvironment(base: NodeJS.ProcessEnv, hostPid: number = process.pid): NodeJS.ProcessEnv {
    return { ...base, [TERMINAL_HOST_PID_VARIABLE]: String(hostPid) };
}

/** True when this process runs in a device terminal that the process `pid` opened. */
export function runsInTerminalOf(pid: number, environment: NodeJS.ProcessEnv = process.env): boolean {
    return environment[TERMINAL_HOST_PID_VARIABLE] === String(pid);
}

/** A copy of `environment` without the variable, for a process that must outlive the terminal's host. */
export function withoutTerminalHost(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const copy = { ...environment };
    delete copy[TERMINAL_HOST_PID_VARIABLE];
    return copy;
}
