import { TransferChannelPort } from '../../devices/files/fileTransferChannel.js';

/**
 * A data channel as the agent's transfer sees it, driven by a test that plays the tab. What the agent sends lands in
 * `binary` and `texts`. `deliver` plays a message from the tab, `closeFromTab` the tab closing the channel.
 */
export class FakeTransferPort implements TransferChannelPort {
    readonly binary: Buffer[] = [];
    readonly texts: string[] = [];
    closed = false;
    /** Set: each binary piece the agent sends is acked at once with the bytes received so far. */
    autoAck = false;
    private messageListener: ((message: string | Buffer) => void) | null = null;
    private readonly closedListeners: Array<() => void> = [];
    private receivedBytes = 0;
    private readonly closedWaiters: Array<() => void> = [];
    private readonly textWaiters: Array<{ matches: (message: Record<string, unknown>) => boolean; resolve: () => void }>
        = [];

    sendBinary(piece: Buffer): void {
        this.binary.push(Buffer.from(piece));
        this.receivedBytes += piece.length;
        if (this.autoAck) {
            const ackBytes = this.receivedBytes;
            setImmediate(() => this.deliver(JSON.stringify({ ack_bytes: ackBytes })));
        }
    }

    sendText(text: string): void {
        this.texts.push(text);
        const message = JSON.parse(text) as Record<string, unknown>;
        for (const waiter of [...this.textWaiters]) {
            if (waiter.matches(message)) {
                this.textWaiters.splice(this.textWaiters.indexOf(waiter), 1);
                waiter.resolve();
            }
        }
    }

    close(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.closedListeners.splice(0).forEach((listener) => listener());
        this.closedWaiters.splice(0).forEach((resolve) => resolve());
    }

    onMessage(listener: (message: string | Buffer) => void): void {
        this.messageListener = listener;
    }

    onClosed(listener: () => void): void {
        if (this.closed) {
            listener();
        } else {
            this.closedListeners.push(listener);
        }
    }

    isOpen(): boolean {
        return !this.closed;
    }

    deliver(message: string | Buffer): void {
        if (!this.closed) {
            this.messageListener?.(message);
        }
    }

    closeFromTab(): void {
        this.close();
    }

    /** Resolves once the channel is closed, by either side. */
    whenClosed(): Promise<void> {
        return this.closed ? Promise.resolve() : new Promise((resolve) => this.closedWaiters.push(resolve));
    }

    /** Resolves once the agent sends a text message holding `key`. */
    whenText(key: string): Promise<void> {
        if (this.messages().some((message) => key in message)) {
            return Promise.resolve();
        }
        return new Promise((resolve) => this.textWaiters.push({ matches: (message) => key in message, resolve }));
    }

    messages(): Array<Record<string, unknown>> {
        return this.texts.map((text) => JSON.parse(text) as Record<string, unknown>);
    }

    /** The first text message holding `key`, by its value. */
    message<T>(key: string): T | undefined {
        return this.messages().find((message) => key in message)?.[key] as T | undefined;
    }

    bytes(): Buffer {
        return Buffer.concat(this.binary);
    }
}
