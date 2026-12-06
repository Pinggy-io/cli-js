import { describe, test, expect } from '@jest/globals';

import { Prompter, askOrCancel } from '../devices/login/prompts.js';

/** Ctrl+C at a question is an answer of its own, not a crash. */

function prompter(ask: () => Promise<string>): Prompter {
    return { ask, askHidden: ask };
}

describe('askOrCancel', () => {
    test('returns the answer', async () => {
        expect(await askOrCancel(prompter(async () => 'y'), 'Go? [y/N] ')).toBe('y');
    });

    test('returns null for Ctrl+C', async () => {
        const ctrlC = Object.assign(new Error('Aborted with Ctrl+C'), { name: 'AbortError' });
        expect(await askOrCancel(prompter(async () => { throw ctrlC; }), 'Go? [y/N] ')).toBeNull();
    });

    test('passes any other error on', async () => {
        await expect(askOrCancel(prompter(async () => { throw new Error('stdin closed'); }), 'Go? [y/N] '))
            .rejects.toThrow('stdin closed');
    });
});
