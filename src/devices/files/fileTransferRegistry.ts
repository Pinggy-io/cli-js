import crypto from "crypto";
import { TransferChannelPort } from "./fileTransferChannel.js";

/**
 * The transfers the agent approved, each waiting for its data channel. The tab opens the channel with the
 * `transfer_id` from the answer as its label, and the direct link hands every new channel here by that label.
 *
 * A transfer waits {@link CHANNEL_WAIT_MILLIS} for its channel, then expires: the download closes its file, the upload
 * deletes its hidden items, and either frees its slot. An id binds once. A label that names no waiting transfer, an
 * expired one, a used one, or anything else, is refused, and the link closes that channel at once.
 */

export const CHANNEL_WAIT_MILLIS = 30_000;
const TRANSFER_ID_PREFIX = "ft-";
/** 128 random bits: 32 hex characters. */
const TRANSFER_ID_RANDOM_BYTES = 16;

/** A transfer the agent approved. */
export interface AcceptedTransfer {
    /** Called once, with the channel whose label is this transfer's id, inside the link's own callback. */
    bind(port: TransferChannelPort): void;
    /** Called once, when no channel came in time, or the agent run ended first. */
    expire(): void;
}

interface Waiting {
    transfer: AcceptedTransfer;
    timer: ReturnType<typeof setTimeout>;
}

export function newTransferId(): string {
    return TRANSFER_ID_PREFIX + crypto.randomBytes(TRANSFER_ID_RANDOM_BYTES).toString("hex");
}

export class FileTransferRegistry {
    private readonly waiting = new Map<string, Waiting>();

    constructor(private readonly waitMillis = CHANNEL_WAIT_MILLIS,
                private readonly makeTransferId: () => string = newTransferId) {}

    /** A new id. An upload names its hidden items after it before it is accepted. */
    newTransferId(): string {
        return this.makeTransferId();
    }

    /** Holds `transfer` for its channel, under the id the answer carries. */
    accept(transferId: string, transfer: AcceptedTransfer): void {
        const timer = setTimeout(() => {
            this.waiting.delete(transferId);
            transfer.expire();
        }, this.waitMillis);
        this.waiting.set(transferId, { transfer, timer });
    }

    /** True when `label` names a waiting transfer, which now holds `port`. False: the caller closes the channel. */
    bind(label: string, port: TransferChannelPort): boolean {
        const waiting = this.waiting.get(label);
        if (!waiting) {
            return false;
        }
        this.waiting.delete(label);
        clearTimeout(waiting.timer);
        waiting.transfer.bind(port);
        return true;
    }

    /** Expires every waiting transfer: the agent run ended. */
    expireAll(): void {
        const waiting = [...this.waiting.values()];
        this.waiting.clear();
        for (const { transfer, timer } of waiting) {
            clearTimeout(timer);
            transfer.expire();
        }
    }
}
