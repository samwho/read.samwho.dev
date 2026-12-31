import type { ReactiveController, ReactiveControllerHost } from "lit";

const MINIMUM_PRESS_DURATION = 100;

/** Keeps brief pointer presses visible long enough for their feedback to render. */
export class PointerPress implements ReactiveController {
	private pointerId: number | null = null;

	private pressedAt = 0;

	private releaseTimer?: number;

	constructor(private readonly host: ReactiveControllerHost & HTMLElement) {
		host.addController(this);
	}

	start = (event: PointerEvent): void => {
		if (!event.isPrimary) {
			return;
		}
		this.clearReleaseTimer();
		this.pointerId = event.pointerId;
		this.pressedAt = performance.now();
		this.host.toggleAttribute("pressing", true);
		// SAFETY: start is registered on the control's HTMLElement press surface.
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
	};

	end = (event: PointerEvent): void => {
		if (event.pointerId !== this.pointerId) {
			return;
		}
		this.pointerId = null;
		const elapsed = performance.now() - this.pressedAt;
		const delay = Math.max(0, MINIMUM_PRESS_DURATION - elapsed);
		this.releaseTimer = window.setTimeout(() => this.finish(), delay);
	};

	hostDisconnected(): void {
		this.pointerId = null;
		this.clearReleaseTimer();
		this.host.removeAttribute("pressing");
	}

	private finish(): void {
		this.releaseTimer = undefined;
		this.host.removeAttribute("pressing");
	}

	private clearReleaseTimer(): void {
		if (this.releaseTimer === undefined) {
			return;
		}
		window.clearTimeout(this.releaseTimer);
		this.releaseTimer = undefined;
	}
}
