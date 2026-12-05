import type { DataChannel } from "node-datachannel";
import {
    ERROR_INVALID_PAYLOAD, ERROR_TRANSFER_TIMEOUT, FileFailure,
} from "./file_schema.js";

/**
 * The data channel of 1 transfer, as the download and the upload see it: the window, the acks, the text messages and
 * 60 s of silence. No envelope and no ids: the channel's label is the transfer.
 *
 * The sender keeps at most `windowBytes` sent and not acked. The receiver acks the bytes it has stored, cumulative,
 * every {@link ACK_EVERY_BYTES} and at the end, so the sender's memory and the receiver's queue stay within 1 window.
 * A receiver that gets more than 1 window past its last ack ends the transfer `invalid_payload`: the other side broke
 * the protocol.
 *
 * Silence counts only while this side waits for the other: a sender with bytes not acked, a receiver owed bytes.
 * {@link SILENCE_LIMIT_MILLIS} of it ends the transfer `transfer_timeout`. A folder being counted, a disk being read
 * or a zip being unpacked is this side's own work, and never times out here.
 *
 * Either side closing the channel cancels the transfer.
 */

/** RFC 8831, section 6.6: without interleaving, 1 message should be at most 16 KB, so transfers take turns. */
export const PIECE_BYTES = 16 * 1024;
export const ACK_EVERY_BYTES = 1024 * 1024;
export const SILENCE_LIMIT_MILLIS = 60_000;
const SILENCE_CHECK_MILLIS = 1_000;

const MESSAGE_SILENCE = "Nothing arrived from the browser for 60 s.";
const MESSAGE_PAST_WINDOW = "The browser sent more than the window allows.";
const MESSAGE_BAD_MESSAGE = "A message on the channel could not be read.";

/** What a transfer needs of 1 data channel: node-datachannel's, or a fake in a test. */
export interface TransferChannelPort {
    sendBinary(piece: Buffer): void;
    sendText(text: string): void;
    /** Closes the channel. Messages already sent still arrive first. */
    close(): void;
    /** The 1 listener for messages. A second call replaces it. */
    onMessage(listener: (message: string | Buffer) => void): void;
    /** Adds a listener for the channel closing, from either side. Each hears it once. */
    onClosed(listener: () => void): void;
    isOpen(): boolean;
}

/**
 * node-datachannel's channel as a {@link TransferChannelPort}. The library keeps 1 callback per event, so the port
 * owns it, and both the link, which counts its channels, and the transfer hear the close.
 */
export function dataChannelPort(channel: DataChannel): TransferChannelPort {
    const closedListeners: Array<() => void> = [];
    let closed = false;
    const notifyClosed = () => {
        if (!closed) {
            closed = true;
            closedListeners.splice(0).forEach((listener) => listener());
        }
    };
    channel.onClosed(notifyClosed);
    channel.onError(() => notifyClosed());
    // The library throws on a send to a channel its connection already destroyed. That channel is closed.
    const sendOrClose = (send: () => void) => {
        if (closed) {
            return;
        }
        try {
            send();
        } catch {
            notifyClosed();
        }
    };
    return {
        sendBinary: (piece) => sendOrClose(() => channel.sendMessageBinary(piece)),
        sendText: (text) => sendOrClose(() => channel.sendMessage(text)),
        close: () => {
            try {
                channel.close();
            } catch {
                // Destroyed with its connection already.
            }
            notifyClosed();
        },
        onMessage: (listener) => channel.onMessage((message) => {
            listener(message instanceof ArrayBuffer ? Buffer.from(message) : message);
        }),
        onClosed: (listener) => {
            if (closed) {
                listener();
            } else {
                closedListeners.push(listener);
            }
        },
        isOpen: () => !closed && channel.isOpen(),
    };
}

/** Why a transfer's channel ended before the transfer did. */
export class TransferEndedError extends Error {
    constructor(readonly failure: FileFailure | null) {
        super(failure?.message ?? "The browser closed the channel.");
    }

    /** The other side closed the channel: a cancel, nothing to send back. */
    get closedByPeer(): boolean {
        return this.failure === null;
    }
}

interface Waiter {
    ready(): boolean;
    resolve(): void;
    reject(err: TransferEndedError): void;
}

export interface TransferChannelOptions {
    windowBytes: number;
    silenceLimitMillis?: number;
}

export class FileTransferChannel {
    private sentBytes = 0;
    private ackedBytes = 0;
    private receivedBytes = 0;
    private lastAckSentBytes = 0;
    /** The bytes the other side owes this one, as a receiver. Null for a sender. */
    private owedBytes: number | null = null;
    private ended: TransferEndedError | null = null;
    private lastActivityAt = Date.now();
    private readonly waiters = new Set<Waiter>();
    private readonly silenceTimer: ReturnType<typeof setInterval>;
    private readonly endListeners: Array<(ended: TransferEndedError) => void> = [];
    private binaryListener: ((piece: Buffer) => void) | null = null;
    private readonly windowBytes: number;
    private readonly silenceLimitMillis: number;

    constructor(private readonly port: TransferChannelPort, options: TransferChannelOptions) {
        this.windowBytes = options.windowBytes;
        this.silenceLimitMillis = options.silenceLimitMillis ?? SILENCE_LIMIT_MILLIS;
        port.onMessage((message) => this.receive(message));
        port.onClosed(() => this.end(new TransferEndedError(null)));
        this.silenceTimer = setInterval(() => this.checkSilence(), SILENCE_CHECK_MILLIS);
        if (!port.isOpen()) {
            this.end(new TransferEndedError(null));
        }
    }

    /** Null while the channel runs. */
    get endedBy(): TransferEndedError | null {
        return this.ended;
    }

    /** Throws the {@link TransferEndedError} once the channel has ended. */
    throwIfEnded(): void {
        if (this.ended) {
            throw this.ended;
        }
    }

    /** Called once, when the channel ends before {@link close}: closed by the other side, silence, or a bad message. */
    onEnd(listener: (ended: TransferEndedError) => void): void {
        if (this.ended) {
            listener(this.ended);
            return;
        }
        this.endListeners.push(listener);
    }

    /**
     * Sends `data` in pieces of at most {@link PIECE_BYTES}, each once the window has room for it. Throws a
     * {@link TransferEndedError} once the channel ends.
     */
    async send(data: Buffer): Promise<void> {
        for (let offset = 0; offset < data.length; offset += PIECE_BYTES) {
            const piece = data.subarray(offset, Math.min(data.length, offset + PIECE_BYTES));
            await this.until(() => this.sentBytes - this.ackedBytes + piece.length <= this.windowBytes);
            this.port.sendBinary(piece);
            this.sentBytes += piece.length;
        }
    }

    /** 1 text message: `total`, `done`, `unpacked_bytes`, `error`. */
    sendMessage(message: object): void {
        if (!this.ended) {
            this.port.sendText(JSON.stringify(message));
        }
    }

    /** The bytes sent so far. */
    get bytesSent(): number {
        return this.sentBytes;
    }

    /** Resolves once the other side has acked every byte sent. Throws a {@link TransferEndedError} if it ends first. */
    allAcked(): Promise<void> {
        return this.until(() => this.ackedBytes >= this.sentBytes);
    }

    /**
     * Makes this side the receiver of `owedBytes`: each binary message goes to `listener`, in order. Text messages
     * from the other side are ignored, so a later tab can add some.
     */
    receiveBytes(owedBytes: number, listener: (piece: Buffer) => void): void {
        this.owedBytes = owedBytes;
        this.binaryListener = listener;
        this.lastActivityAt = Date.now();
    }

    /**
     * The receiver stored `storedBytes`, cumulative. Acks every {@link ACK_EVERY_BYTES}, and at the last owed byte.
     */
    stored(storedBytes: number): void {
        const atEnd = this.owedBytes !== null && storedBytes >= this.owedBytes;
        if (storedBytes - this.lastAckSentBytes >= ACK_EVERY_BYTES || (atEnd && storedBytes > this.lastAckSentBytes)) {
            this.lastAckSentBytes = storedBytes;
            this.lastActivityAt = Date.now();
            this.sendMessage({ ack_bytes: storedBytes });
        }
    }

    /** Ends the channel from this side, after the last message. Messages already sent still arrive first. */
    close(): void {
        this.finish(null);
        this.port.close();
    }

    /** Sends `error`, then closes: "The device closes the channel next". */
    fail(failure: FileFailure): void {
        this.sendMessage({ error: failure });
        this.close();
    }

    private receive(message: string | Buffer): void {
        if (this.ended) {
            return;
        }
        this.lastActivityAt = Date.now();
        if (typeof message === "string") {
            this.receiveText(message);
            return;
        }
        if (this.binaryListener === null || this.owedBytes === null) {
            this.end(invalid(MESSAGE_BAD_MESSAGE));
            return;
        }
        this.receivedBytes += message.length;
        if (this.receivedBytes - this.lastAckSentBytes > this.windowBytes) {
            this.end(invalid(MESSAGE_PAST_WINDOW));
            return;
        }
        this.binaryListener(message);
    }

    private receiveText(text: string): void {
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            this.end(invalid(MESSAGE_BAD_MESSAGE));
            return;
        }
        if (typeof parsed !== "object" || parsed === null || !("ack_bytes" in parsed) || this.owedBytes !== null) {
            return;
        }
        const ackBytes = parsed.ack_bytes;
        if (typeof ackBytes !== "number" || !Number.isInteger(ackBytes) || ackBytes < this.ackedBytes
            || ackBytes > this.sentBytes) {
            this.end(invalid(MESSAGE_BAD_MESSAGE));
            return;
        }
        this.ackedBytes = ackBytes;
        this.wake();
    }

    /** Resolves once `ready` holds, rechecked on each ack. Throws a {@link TransferEndedError} once the channel ends. */
    private until(ready: () => boolean): Promise<void> {
        if (this.ended) {
            return Promise.reject(this.ended);
        }
        if (ready()) {
            return Promise.resolve();
        }
        this.lastActivityAt = Date.now();
        return new Promise((resolve, reject) => {
            this.waiters.add({ ready, resolve, reject });
        });
    }

    private wake(): void {
        for (const waiter of this.waiters) {
            if (waiter.ready()) {
                this.waiters.delete(waiter);
                waiter.resolve();
            }
        }
    }

    /** This side waits for the other: bytes not acked as a sender, bytes owed as a receiver. */
    private waitingForPeer(): boolean {
        if (this.owedBytes !== null) {
            return this.receivedBytes < this.owedBytes;
        }
        return this.sentBytes > this.ackedBytes;
    }

    private checkSilence(): void {
        if (this.waitingForPeer() && Date.now() - this.lastActivityAt >= this.silenceLimitMillis) {
            this.end({ code: ERROR_TRANSFER_TIMEOUT, message: MESSAGE_SILENCE });
        }
    }

    /**
     * The channel ended before {@link close}. A failure this side found, silence or a bad message, goes to the other
     * side as `error`, then the channel closes. The other side closing sends nothing.
     */
    private end(cause: TransferEndedError | FileFailure): void {
        if (this.ended) {
            return;
        }
        const ended = cause instanceof TransferEndedError ? cause : new TransferEndedError(cause);
        if (ended.failure) {
            this.port.sendText(JSON.stringify({ error: ended.failure }));
        }
        this.finish(ended);
        if (ended.failure) {
            this.port.close();
        }
        this.endListeners.splice(0).forEach((listener) => listener(ended));
    }

    /** Stops the timer and fails every waiter. `ended` null: closed by this side. */
    private finish(ended: TransferEndedError | null): void {
        clearInterval(this.silenceTimer);
        this.ended = ended ?? this.ended ?? new TransferEndedError(null);
        this.binaryListener = null;
        const waiters = [...this.waiters];
        this.waiters.clear();
        waiters.forEach((waiter) => waiter.reject(this.ended!));
    }
}

function invalid(message: string): FileFailure {
    return { code: ERROR_INVALID_PAYLOAD, message };
}
