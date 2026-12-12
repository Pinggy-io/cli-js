import { describe, test, expect } from '@jest/globals';

import {
    TERMINAL_HOST_PID_VARIABLE, runsInTerminalOf, shellEnvironment, withoutTerminalHost,
} from '../devices/terminal/terminalHost.js';

/** A device terminal's shell names the process that opened it, so `pinggy daemon restart` there can hand off. */

describe('terminal host', () => {
    test('a shell gets the PID of the process that opens it, and keeps the rest of the environment', () => {
        expect(shellEnvironment({ HOME: '/home/me' }, 4242)).toEqual({ HOME: '/home/me', PINGGY_TERMINAL_HOST_PID: '4242' });
    });

    test('a command knows it runs in a terminal of that process, and of no other', () => {
        const environment = { [TERMINAL_HOST_PID_VARIABLE]: '4242' };
        expect(runsInTerminalOf(4242, environment)).toBe(true);
        expect(runsInTerminalOf(4343, environment)).toBe(false);
        expect(runsInTerminalOf(4242, {})).toBe(false);
    });

    test('a process that must outlive the terminal gets a copy without the variable', () => {
        const environment = { HOME: '/home/me', [TERMINAL_HOST_PID_VARIABLE]: '4242' };
        expect(withoutTerminalHost(environment)).toEqual({ HOME: '/home/me' });
        expect(environment[TERMINAL_HOST_PID_VARIABLE]).toBe('4242');
    });
});
