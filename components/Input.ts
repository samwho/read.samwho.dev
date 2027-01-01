import { css, html, LitElement } from "lit";
import { customElement } from "lit/decorators.js";

/**
 * A themed text input. Supply an input or textarea in the `control` slot
 * to keep its label, value and native validation in the light DOM.
 */
@customElement("s-input")
export class Input extends LitElement {
	static override styles = css`
		:host {
			display: block;
			min-width: 0;
		}
		::slotted(input),
		::slotted(textarea) {
			box-sizing: border-box;
			width: 100%;
			min-width: 0;
			min-height: var(--control-min-height);
			border: var(--border-width-thin) solid var(--color-border-control);
			border-radius: var(--radius-control);
			padding: var(--control-padding-block) var(--control-padding-inline);
			font: var(--type-ui-size)/var(--type-ui-line-height)
				var(--font-family-body);
			background: var(--color-surface-input);
			color: var(--color-text-input);
		}
		::slotted(:focus-visible) {
			outline: var(--focus-ring-width) solid var(--focus-ring-color);
			outline-offset: var(--focus-ring-offset);
		}
	`;

	protected override render() {
		return html`<slot name="control"></slot>`;
	}
}
