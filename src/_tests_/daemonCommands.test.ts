import { describe, test, expect } from '@jest/globals';

import { daemonVerbArgumentError } from '../cli/subcommand/handlers/daemonCommandsHandler.js';

/** `pinggy daemon <verb>` takes no word after the verb, so `daemon stop api` never stops every tunnel. */

describe('daemonVerbArgumentError', () => {
    test.each(['start', 'stop', 'restart', 'status'])('"%s" alone is fine', (verb) => {
        expect(daemonVerbArgumentError(verb, [])).toBeNull();
    });

    test.each(['start', 'stop', 'restart'])('"%s" with a name names the tunnel command', (verb) => {
        expect(daemonVerbArgumentError(verb, ['api'])).toBe(
            `"pinggy daemon ${verb}" ${verb}s the daemon and takes no name. To ${verb} a tunnel, run: pinggy ${verb} api`);
    });

    test('"status" with a word points at pinggy ps', () => {
        expect(daemonVerbArgumentError('status', ['api']))
            .toBe('"pinggy daemon status" takes no argument. To list the tunnels, run: pinggy ps');
    });

    test('an unknown verb is left to the router', () => {
        expect(daemonVerbArgumentError('reload', ['api'])).toBeNull();
    });
});
