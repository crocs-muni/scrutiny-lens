/**
 * Session-surface admission readouts (issue #219, ADR 0004, spec §2/§3).
 *
 * Trust is admission, not a filter: nothing here decides whether a
 * Selection's dossier renders — a restored Selection still renders, with
 * the reason named (CONTEXT). These only answer what the session surface
 * can SHOW, and they are pure over the observed set so the route keeps the
 * reactive wiring.
 *
 * The one distinction they exist for: admitted EVENTS and admitted DRAWABLE
 * RECORDS are not the same question. Fabric's TR-2 credits a listed
 * author's Binding even when both endpoints are foreign, so counting
 * `admittedEvents.length` called such a session non-empty while its canvas
 * had nothing to draw (review finding, issue #219).
 */

import { scrutinyEventType, type NostrEvent } from '$lib/fabric';

/** spec §0: every record is an event — the canvas draws two kinds of node. */
function isNodeRecord(event: NostrEvent): boolean {
	const type = scrutinyEventType(event);
	return type === 'product' || type === 'metadata';
}

/** Every observed event the trusted view hides. This is spec §3's
 * results-header number: bindings, patches and deletions count too. */
export function hiddenEventCount(
	observed: readonly NostrEvent[],
	admittedIds: ReadonlySet<string>
): number {
	let hidden = 0;
	for (const event of observed) if (!admittedIds.has(event.id)) hidden++;
	return hidden;
}

/** Product/metadata records the view hides — what the session surface
 * counts, because it is what its canvas could draw. */
export function hiddenRecordCount(
	observed: readonly NostrEvent[],
	admittedIds: ReadonlySet<string>
): number {
	let hidden = 0;
	for (const event of observed) {
		if (isNodeRecord(event) && !admittedIds.has(event.id)) hidden++;
	}
	return hidden;
}

/** The session observes drawable records and admits none of them: the
 * canvas is empty for admission, not for eviction. Admitted bindings or
 * patches alone must not answer this (see the header). */
export function trustedViewEmpty(
	observed: readonly NostrEvent[],
	admittedIds: ReadonlySet<string>
): boolean {
	let hiddenRecords = 0;
	for (const event of observed) {
		if (!isNodeRecord(event)) continue;
		if (admittedIds.has(event.id)) return false;
		hiddenRecords++;
	}
	return hiddenRecords > 0;
}

/** The Selection is observed by THIS session but the view hides it: the
 * drawer names admission as the reason and still renders the dossier. A
 * selection outside the observed set is absent, not admission, and must
 * never be reported as such. */
export function selectionOutsideTrust(
	observed: readonly NostrEvent[],
	admittedIds: ReadonlySet<string>,
	selectedId: string | null
): boolean {
	if (selectedId === null) return false;
	return !admittedIds.has(selectedId) && observed.some((event) => event.id === selectedId);
}
