import { logger } from "../../logger.js";
import { Envelope, event, response } from "../envelope.js";
import {
    CHANNEL_DIRECT, DirectCandidateSchema, DirectOfferResult, DirectOfferSchema, ERROR_DIRECT_LINK_DISABLED,
    ERROR_INVALID_PAYLOAD, ERROR_UNSUPPORTED_OP, OP_CANDIDATE, OP_OFFER, directError,
} from "./direct_schema.js";
import { DirectLinks } from "./directLinks.js";

/**
 * The `direct` channel: `offer`, a request answered on its own id and op, and `candidate`, an event both ways, never
 * answered. The links themselves live in {@link DirectLinks}, for the whole agent run, across reconnects.
 *
 * Off until a `welcome` says `direct_link_enabled: true`: every offer then answers `direct_link_disabled`, and a
 * candidate is dropped. `direct_max_links` from the same `welcome` caps the links held at once. Without it, no link
 * opens.
 *
 * Log lines carry the op, the id and the outcome, never an SDP, a candidate or a credential.
 */

const OUTCOME_ANSWERED = "answered";

export interface DirectLinkHandlerDependencies {
    send(frame: Envelope): void;
    links: DirectLinks;
}

export class DirectLinkHandler {
    private enabled = false;
    private maxLinks = 0;

    constructor(private readonly dependencies: DirectLinkHandlerDependencies) {}

    /** From each `welcome`. Links already open stay, even past a lower limit. */
    configure(directLinkEnabled: boolean | undefined, maxLinks?: number): void {
        this.enabled = directLinkEnabled === true;
        this.maxLinks = maxLinks ?? 0;
    }

    /** Never throws. */
    async handle(envelope: Envelope): Promise<void> {
        if (envelope.kind === "event" && envelope.op === OP_CANDIDATE) {
            this.candidate(envelope);
            return;
        }
        if (envelope.kind !== "req") {
            return;
        }
        if (envelope.op !== OP_OFFER) {
            this.answer(envelope, directError(ERROR_UNSUPPORTED_OP, `Unsupported operation: direct/${envelope.op}`));
            return;
        }
        this.answer(envelope, await this.offer(envelope));
    }

    /** Closes every link: the agent run ended. */
    closeAll(): void {
        this.dependencies.links.closeAll();
    }

    private async offer(envelope: Envelope): Promise<DirectOfferResult> {
        const parsed = DirectOfferSchema.safeParse(envelope.payload);
        if (!parsed.success) {
            return directError(ERROR_INVALID_PAYLOAD, "The offer could not be read.");
        }
        if (!this.enabled) {
            return directError(ERROR_DIRECT_LINK_DISABLED, "Direct links are off for this device.");
        }
        try {
            return await this.dependencies.links.offer(parsed.data, this.maxLinks);
        } catch {
            // The links answer every failure themselves. This keeps a bug from becoming an unhandled rejection.
            return directError(ERROR_DIRECT_LINK_DISABLED, "The direct link stopped unexpectedly.");
        }
    }

    private candidate(envelope: Envelope): void {
        const parsed = DirectCandidateSchema.safeParse(envelope.payload);
        if (this.enabled && parsed.success) {
            this.dependencies.links.candidate(parsed.data);
        }
    }

    private answer(envelope: Envelope, result: DirectOfferResult): void {
        logger.debug("Device agent direct request", {
            op: envelope.op,
            id: envelope.id,
            outcome: "error" in result ? result.error.code : OUTCOME_ANSWERED,
        });
        // On whichever socket is live now, or nowhere. The browser times out on its own.
        this.dependencies.send(response(envelope, envelope.op, result));
    }
}

/** A `direct/candidate` event for the dashboard to route to the tab. */
export function candidateEvent(payload: unknown): Envelope {
    return event(CHANNEL_DIRECT, OP_CANDIDATE, payload);
}
