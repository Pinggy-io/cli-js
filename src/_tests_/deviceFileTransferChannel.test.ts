import { describe, test, expect, afterEach, jest } from '@jest/globals';

import { ERROR_INVALID_PAYLOAD, ERROR_TRANSFER_TIMEOUT } from '../devices/files/file_schema.js';
import {
    ACK_EVERY_BYTES, FileTransferChannel, PIECE_BYTES, SILENCE_LIMIT_MILLIS, TransferEndedError,
} from '../devices/files/fileTransferChannel.js';
import { CHANNEL_WAIT_MILLIS, FileTransferRegistry } from '../devices/files/fileTransferRegistry.js';
import { FakeTransferPort } from './helpers/fakeTransferPort.js';

/**
 * The data channel of 1 transfer: the window, the acks, 60 s of silence, and the registry that holds an approved
 * transfer for 30 s until its channel comes.
 */

const WINDOW_BYTES = 4 * PIECE_BYTES;

function channelOn(port: FakeTransferPort, windowBytes = WINDOW_BYTES): FileTransferChannel {
    return new FileTransferChannel(port, { windowBytes });
}

function ack(port: FakeTransferPort, bytes: number): void {
    port.deliver(JSON.stringify({ ack_bytes: bytes }));
}

/** Lets the promise callbacks queued so far run. */
async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await Promise.resolve();
    }
}

afterEach(() => {
    jest.useRealTimers();
});

describe('sending', () => {
    test('cuts data into 16 KB pieces', async () => {
        const port = new FakeTransferPort();
        port.autoAck = true;
        const channel = channelOn(port);
        await channel.send(Buffer.alloc(PIECE_BYTES * 2 + 5, 1));
        expect(port.binary.map((piece) => piece.length)).toEqual([PIECE_BYTES, PIECE_BYTES, 5]);
        expect(channel.bytesSent).toBe(PIECE_BYTES * 2 + 5);
        channel.close();
    });

    test('stops at the window until an ack makes room', async () => {
        const port = new FakeTransferPort();
        const channel = channelOn(port);
        let finished = false;
        const sending = channel.send(Buffer.alloc(WINDOW_BYTES + PIECE_BYTES, 1)).then(() => {
            finished = true;
        });
        await settle();
        expect(port.bytes().length).toBe(WINDOW_BYTES);
        expect(finished).toBe(false);

        ack(port, PIECE_BYTES);
        await sending;
        expect(port.bytes().length).toBe(WINDOW_BYTES + PIECE_BYTES);
        channel.close();
    });

    test('an ack past the bytes sent ends the transfer as invalid_payload', async () => {
        const port = new FakeTransferPort();
        const channel = channelOn(port);
        await channel.send(Buffer.alloc(10, 1));
        ack(port, 11);
        expect(channel.endedBy?.failure?.code).toBe(ERROR_INVALID_PAYLOAD);
        expect(port.message<{ code: string }>('error')?.code).toBe(ERROR_INVALID_PAYLOAD);
        expect(port.closed).toBe(true);
    });

    test('the tab closing the channel fails the send waiting for room, with nothing sent back', async () => {
        const port = new FakeTransferPort();
        const channel = channelOn(port);
        const sending = channel.send(Buffer.alloc(WINDOW_BYTES + 1, 1));
        await settle();
        port.closeFromTab();
        const ended = await sending.then(() => null, (err: unknown) => err);
        expect(ended).toBeInstanceOf(TransferEndedError);
        expect((ended as TransferEndedError).closedByPeer).toBe(true);
        expect(port.texts).toEqual([]);
    });

    test('60 s with bytes not acked ends the transfer as transfer_timeout', async () => {
        jest.useFakeTimers();
        const port = new FakeTransferPort();
        const channel = channelOn(port);
        const ended = new Promise<TransferEndedError>((resolve) => channel.onEnd(resolve));
        await channel.send(Buffer.alloc(10, 1));
        jest.advanceTimersByTime(SILENCE_LIMIT_MILLIS - 2_000);
        expect(channel.endedBy).toBeNull();
        jest.advanceTimersByTime(3_000);
        expect((await ended).failure?.code).toBe(ERROR_TRANSFER_TIMEOUT);
        expect(port.message<{ code: string }>('error')?.code).toBe(ERROR_TRANSFER_TIMEOUT);
    });

    test('silence while nothing is owed never times out: a folder being counted, say', () => {
        jest.useFakeTimers();
        const port = new FakeTransferPort();
        const channel = channelOn(port);
        jest.advanceTimersByTime(SILENCE_LIMIT_MILLIS * 3);
        expect(channel.endedBy).toBeNull();
        channel.close();
    });
});

describe('receiving', () => {
    test('acks every 1 MB stored and at the last owed byte', () => {
        const port = new FakeTransferPort();
        const channel = channelOn(port, ACK_EVERY_BYTES * 4);
        const total = ACK_EVERY_BYTES * 2 + 100;
        channel.receiveBytes(total, () => undefined);
        channel.stored(ACK_EVERY_BYTES - 1);
        channel.stored(ACK_EVERY_BYTES);
        channel.stored(ACK_EVERY_BYTES * 2);
        channel.stored(total);
        expect(port.messages()).toEqual([
            { ack_bytes: ACK_EVERY_BYTES }, { ack_bytes: ACK_EVERY_BYTES * 2 }, { ack_bytes: total },
        ]);
        channel.close();
    });

    test('bytes past 1 window from the last ack end the transfer as invalid_payload', () => {
        const port = new FakeTransferPort();
        const channel = channelOn(port);
        const pieces: Buffer[] = [];
        channel.receiveBytes(WINDOW_BYTES * 2, (piece) => pieces.push(piece));
        for (let i = 0; i < 4; i++) {
            port.deliver(Buffer.alloc(PIECE_BYTES, 1));
        }
        expect(channel.endedBy).toBeNull();
        port.deliver(Buffer.alloc(1, 1));
        expect(channel.endedBy?.failure?.code).toBe(ERROR_INVALID_PAYLOAD);
        expect(pieces).toHaveLength(4);
    });

    test('60 s with bytes still owed ends the transfer as transfer_timeout', () => {
        jest.useFakeTimers();
        const port = new FakeTransferPort();
        const channel = channelOn(port);
        channel.receiveBytes(100, () => undefined);
        port.deliver(Buffer.alloc(50, 1));
        jest.advanceTimersByTime(SILENCE_LIMIT_MILLIS + 1_000);
        expect(channel.endedBy?.failure?.code).toBe(ERROR_TRANSFER_TIMEOUT);
    });

    test('no timeout once every owed byte arrived: the unpack is this side\'s own work', () => {
        jest.useFakeTimers();
        const port = new FakeTransferPort();
        const channel = channelOn(port);
        channel.receiveBytes(100, () => undefined);
        port.deliver(Buffer.alloc(100, 1));
        jest.advanceTimersByTime(SILENCE_LIMIT_MILLIS * 3);
        expect(channel.endedBy).toBeNull();
        channel.close();
    });
});

describe('the registry', () => {
    function transfer() {
        return { bind: jest.fn(), expire: jest.fn() };
    }

    test('binds a waiting transfer by its label, once', () => {
        const registry = new FileTransferRegistry();
        const waiting = transfer();
        const transferId = registry.newTransferId();
        registry.accept(transferId, waiting);
        const port = new FakeTransferPort();
        expect(registry.bind(transferId, port)).toBe(true);
        expect(waiting.bind).toHaveBeenCalledWith(port);
        expect(registry.bind(transferId, new FakeTransferPort())).toBe(false);
    });

    test('ids are ft- and 32 hex characters', () => {
        expect(new FileTransferRegistry().newTransferId()).toMatch(/^ft-[0-9a-f]{32}$/);
    });

    test('refuses a label that names no transfer', () => {
        expect(new FileTransferRegistry().bind('ft-0000', new FakeTransferPort())).toBe(false);
    });

    test('expires a transfer whose channel does not come in 30 s, and refuses it after', () => {
        jest.useFakeTimers();
        const registry = new FileTransferRegistry();
        const waiting = transfer();
        const transferId = registry.newTransferId();
        registry.accept(transferId, waiting);
        jest.advanceTimersByTime(CHANNEL_WAIT_MILLIS - 1);
        expect(waiting.expire).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(waiting.expire).toHaveBeenCalledTimes(1);
        expect(registry.bind(transferId, new FakeTransferPort())).toBe(false);
        expect(waiting.bind).not.toHaveBeenCalled();
    });

    test('expireAll lets every waiting transfer go', () => {
        const registry = new FileTransferRegistry();
        const first = transfer();
        const second = transfer();
        registry.accept(registry.newTransferId(), first);
        registry.accept(registry.newTransferId(), second);
        registry.expireAll();
        expect(first.expire).toHaveBeenCalledTimes(1);
        expect(second.expire).toHaveBeenCalledTimes(1);
    });
});
