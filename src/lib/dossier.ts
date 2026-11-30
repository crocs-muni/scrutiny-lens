/**
 * Dossier derivation (issue #29a) — the detail drawer's single data source.
 *
 * Everything here is deterministic: the drawer's four sections render this
 * shape verbatim, so the drawer's landing PR can assert "AI writes nothing in
 * the drawer" structurally (spec §2 rule 1). The cache reads are the
 * interpretations the trust lanes already wrote and persisted (spec §6): a
 * product's card title/description, or a linked record's node-tile title and
 * label. A subject neither lane touched never spawns an AI call — it falls back
 * to the exact rule-5 vocabulary the card shows (deriveFallbackTitle, exported
 * from cards.ts so the fallback cannot drift between surfaces).
 *
 * Protocol seam rulings baked in:
 * - core.resolve() is the sole patch source (AGENTS.md hard rule). History
 *   rows map Resolution fields 1:1 — no chain reconstruction of our own,
 *   which is why a forked chain lists exactly what resolve() reports (shared
 *   parent + branches) instead of manufacturing positions it did not give.
 * - Content shows what resolve() computed, bannered when that content is
 *   frozen (halted/forked/aborted): signed truth with a named scope. The
 *   aborted banner says "stopped at limit", NEVER "halted" — §5.4 forbids
 *   surfacing a resource ceiling as a HALT.
 * - History = canonical chain rows + the retraction row + a non-canonical
 *   group (root-author pending patches + foreign overlays with their §7.3
 *   state). The drawer count equals rows rendered (spec §2 rule 2).
 * - Files rows mirror the fabric seam's own edge semantics: verb = binding
 *   content, arrowhead at the root end (Metadata → Product). A counterparty
 *   outside the admitted set renders as a bare mono id — never a fabricated
 *   label.
 */

import {
	DELETION_KIND,
	bindingEndpoints,
	isDefaultViewRetracted,
	resolve,
	scrutinyEventType,
	tagValues,
	type CoreNostrEvent,
	type NostrEvent,
	type OverlayState,
	type Resolution,
	type TrustProvider
} from '$lib/fabric';
import { deriveFallbackTitle, type ProductCard } from '$lib/pipeline/cards';
import { subjectTitleOf, type NodeTile } from '$lib/graph/subject-graph';
import { artifactsOf, type ArtifactRef } from '$lib/artifacts';

export interface DossierTitle {
	text: string;
	/** Cache hit → true (sans, AI prose). Miss → false (mono, rule-5). */
	interpreted: boolean;
}

/** Point-states the History section renders (spec §0 via resolve() fields).
 * `position` is 1-based on the canonical chain, 0 for the root row, and null
 * for every non-canonical row — resolve() reports no chain position for
 * overlays/pending, and inventing one would be hand-rolled chain logic. */
export type ChainPointState =
	| 'root'
	| 'applied'
	| 'halted-here'
	| 'fork-parent'
	| 'fork-branch'
	| 'pending'
	| 'overlay'
	| 'retraction';

/** One History row, discriminated on `observed` (issue #165): an observed
 * row carries the admitted event, so author and signed time come from
 * evidence and cannot be invented; a reference the admitted set does not
 * hold names only its id — no author, no timestamp (spec §2 rule 5). */
interface HistoryRowBase {
	id: string;
	position: number | null;
	state: ChainPointState;
	/** §7.3 state word — set iff state === 'overlay'. */
	overlayState?: OverlayState;
	/** The overlay's target id (mono detail in the row). */
	targetId?: string;
	/** False → renders under the "not in the canonical chain" group. */
	canonical: boolean;
}

interface ObservedHistoryRow extends HistoryRowBase {
	observed: true;
	/** The admitted event this row is about. */
	event: NostrEvent;
}

interface UnobservedHistoryRow extends HistoryRowBase {
	observed: false;
}

export type HistoryRow = ObservedHistoryRow | UnobservedHistoryRow;

export interface FileRow {
	/** Artifact identity (`${recordId}#${fnv1a(url)}`) — unique per
	 * (record, artifact), stable across refetches (artifacts.ts). */
	id: string;
	artifact: ArtifactRef;
	/** The record that DESCRIBES this artifact — the deep-link target
	 * (BIBLE-678: Files rows are the drawer's way INTO records). */
	recordId: string;
	/** Describing record's title — cache-first (sans) or rule-5 fallback
	 * (mono); null + 'this record' when the subject itself carries the
	 * artifact (its tiles are interpreted elsewhere). */
	recordTitle: DossierTitle | null;
	/** The binding's verb bringing the record (clipped ≤VERB_CLIP, chip);
	 * null for subject-own artifacts. */
	verb: string | null;
	bindingId: string | null;
	/** Metadata → Product edge direction of the provenance binding;
	 * 'subject' for subject-own rows. */
	destination: 'subject' | 'counterparty';
}

/** The drawer's provenance sentence for a bound record (#136/#141): never a
 * bare fragment beside a hash-like token — the 2026-10-19 review read that
 * shape as an error ("this error means that it's wrong"), and a 64-hex event
 * id standing in for a name is exactly that.
 *
 * Takes a TITLE, not a row: subject-own rows have no title and the template
 * keeps its own quieter "this record" voice for them, so a row-shaped input
 * would only carry a null arm nothing renders. */
export function incomingFrom(title: DossierTitle): DossierTitle {
	return { text: `incoming from ${title.text}`, interpreted: title.interpreted };
}

export interface DossierContent {
	/** Frozen-but-signed content on halted/forked/aborted; null on absent. */
	text: string | null;
	/** Deterministic state line; null when the chain fully resolved. */
	banner: string | null;
}

/** How a record the trusted list does not hold entered the admitted view:
 * a trusted publisher's binding from a record that is on the list. Null for
 * records whose own publisher is trusted (the direct case) and for anything
 * with no such binding — the drawer renders nothing rather than guessing. */
export interface AdmittedVia {
	bindingId: string;
	publisherPubkey: string;
	/** The binding's other endpoint, under the title the app already shows
	 * for it (card, tile, rule-5 fallback) — never an invented name. */
	otherTitle: string;
}

export interface Dossier {
	subject: NostrEvent;
	subjectType: 'product' | 'metadata';
	retracted: boolean;
	title: DossierTitle;
	/** AI description, products only, cache-only — undefined on miss. */
	snippet: string | undefined;
	identifiers: string[];
	publisher: string;
	createdAt: number;
	/** Section counts (spec §2 rule 2): every count equals rows rendered.
	 * summary = identifier chips; history = all History rows; files = Files. */
	counts: { summary: number; history: number; files: number };
	content: DossierContent;
	history: HistoryRow[];
	files: FileRow[];
	/** Non-null only when the record reached the trusted view through a
	 * trusted publisher's binding (spec §3/§9, ADR 0004). */
	admittedVia: AdmittedVia | null;
}

function pluralize(n: number, word: string): string {
	return n === 1 ? `1 ${word}` : `${n} ${word}s`;
}

/** The verb-chip / edge-label clip width: corpus bindings carry machine
 * sentences ("SCRUTINY Binding: … reference A → B"), not N1's four-letter
 * verbs — one shared cap for the Files chip and the canvas edge label
 * (full text stays reachable: Content pane, title attr). */
export const VERB_CLIP = 28;

function contentOf(resolution: Resolution): DossierContent {
	const chain = resolution.chain;
	switch (chain.status) {
		case 'resolved':
			return { text: chain.content, banner: null };
		case 'halted':
			// applied.length = patches that made it in; the content truth
			// stops there — the banner names the freeze point, never hides it.
			return {
				text: chain.content,
				banner:
					chain.applied.length === 0
						? 'halted — content is the unpatched root'
						: `halted after ${pluralize(chain.applied.length, 'patch')} — content frozen at the last good state`
			};
		case 'forked':
			return {
				text: chain.content,
				banner: 'forked — content frozen at the shared parent'
			};
		case 'aborted':
			// §5.4: a resource ceiling is never surfaced as a HALT.
			return {
				text: chain.content,
				banner:
					chain.applied.length === 0
						? `stopped at limit before any patch applied · ${chain.limit}`
						: `stopped at limit after ${pluralize(chain.applied.length, 'patch')} · ${chain.limit}`
			};
		case 'absent':
			return {
				text: null,
				banner:
					chain.reason === 'root-unobserved'
						? 'no content — the root event is not in this result set'
						: 'no content — this event is not a patchable root'
			};
	}
}

/** Honoured retractions of the subject (DEL-1: kind-5, same pubkey, e-tag). */
function retractionOf(
	subject: CoreNostrEvent,
	coreEvents: CoreNostrEvent[]
): CoreNostrEvent | undefined {
	const deletions = coreEvents.filter((e) => e.kind === DELETION_KIND);
	if (!isDefaultViewRetracted(subject, deletions)) return undefined;
	return deletions.find(
		(d) => d.pubkey === subject.pubkey && tagValues(d, 'e').includes(subject.id)
	);
}

/** History = canonical chain + retraction row + the non-canonical group
 * (issue #29 ruling 5). Exported for the #165 trust gate only — the four-input
 * join itself is the seam #166 moves into core's buildDossier(); do not grow
 * it here. */
export function historyRows(
	subject: NostrEvent,
	resolution: Resolution,
	events: NostrEvent[],
	coreEvents: CoreNostrEvent[]
): HistoryRow[] {
	const byId = new Map(events.map((e) => [e.id, e]));
	/** The admitted event when the set holds this id, else the explicit
	 * unobserved row — the only row constructor, so there is no shape for a
	 * synthesized author or timestamp to fit (#165). */
	function rowFor(id: string, point: Omit<HistoryRowBase, 'id'>): HistoryRow {
		const event = byId.get(id);
		return event === undefined
			? { id, ...point, observed: false }
			: { id, ...point, observed: true, event };
	}

	// deriveDossier already returned null when the subject is not in
	// `events`, so the root row's lookup is self-identity: always observed.
	const rows: HistoryRow[] = [
		rowFor(subject.id, { position: 0, state: 'root', canonical: true })
	];

	const chain = resolution.chain;
	if (chain.status === 'resolved' || chain.status === 'halted' || chain.status === 'aborted') {
		chain.applied.forEach((id, i) => {
			rows.push(rowFor(id, { position: i + 1, state: 'applied', canonical: true }));
		});
	}
	if (chain.status === 'halted') {
		rows.push(
			rowFor(chain.haltedAt, {
				position: chain.applied.length + 1,
				state: 'halted-here',
				canonical: true
			})
		);
	}
	if (chain.status === 'forked') {
		rows.push(
			rowFor(chain.forkParentId, { position: null, state: 'fork-parent', canonical: true })
		);
		for (const id of chain.branchIds) {
			rows.push(rowFor(id, { position: null, state: 'fork-branch', canonical: false }));
		}
	}

	// The retraction event is its own row, closing the CANONICAL block
	// (ruling 5: chain + retraction + a distinct non-canonical group —
	// pushing it here, never after the group, keeps it out of the
	// "not in the canonical chain" bucket regardless of what else resolves).
	const retraction = retractionOf(subject as unknown as CoreNostrEvent, coreEvents);
	if (retraction !== undefined) {
		rows.push(
			rowFor(retraction.id, { position: null, state: 'retraction', canonical: true })
		);
	}

	// Non-canonical group (issue #29 ruling 5): root-author pending patches,
	// then foreign overlays carrying their §7.3 state word.
	for (const id of resolution.pending) {
		rows.push(rowFor(id, { position: null, state: 'pending', canonical: false }));
	}
	for (const overlay of resolution.overlays) {
		rows.push(
			rowFor(overlay.id, {
				position: null,
				state: 'overlay',
				overlayState: overlay.state,
				targetId: overlay.targetId,
				canonical: false
			})
		);
	}
	return rows;
}

/** Files = the record's ARTIFACTS (issue #77 ruling): imeta descriptors
 * ONLY (2026-09-17 ruling), via artifactsOf — never "any URL in content".
 * Subject-own artifacts list first ("this record", verb-free); provenance
 * rows follow per (binding × artifact) scanned over ADMITTED bindings —
 * deliberately NOT graph.edges (resolveGraph drops bindings whose other end
 * wasn't fetched): a delivered binding is evidence anyway (dossier.ts's
 * intentional divergence from the card footer, kept). A counterparty that
 * wasn't admitted contributes no rows — artifacts are unreadable without
 * the record, and inventing a description would fabricate (spec §2). */
function fileRows(
	subjectId: string,
	events: NostrEvent[],
	coreEvents: CoreNostrEvent[],
	cards: ProductCard[]
): FileRow[] {
	const byId = new Map(events.map((e) => [e.id, e]));
	const rows: FileRow[] = [];
	const subject = byId.get(subjectId);
	if (subject !== undefined) {
		for (const artifact of artifactsOf(subject)) {
			rows.push({
				id: artifact.id,
				artifact,
				recordId: subjectId,
				recordTitle: null, // "this record" in the template
				verb: null,
				bindingId: null,
				destination: 'subject'
			});
		}
	}
	for (const event of coreEvents) {
		if (scrutinyEventType(event) !== 'binding') continue;
		const endpoints = bindingEndpoints(event);
		if (endpoints === undefined) continue;
		if (endpoints.rootId !== subjectId && endpoints.linkId !== subjectId) continue;
		// One predicate projects both facts: the other endpoint, and which
		// side of the Metadata → Product arrow the subject sits on (N1⑦).
		const subjectIsRoot = endpoints.rootId === subjectId;
		const counterpartyId = subjectIsRoot ? endpoints.linkId : endpoints.rootId;
		const counterparty = byId.get(counterpartyId);
		if (counterparty === undefined) continue;
		const card = cards.find((c) => c.id === counterpartyId);
		// A record with neither content nor an identifier falls back to its
		// own event id (cards.ts's rule-5 last resort). On the card face that
		// is a unique handle; here it is a token beside an arrow, which reads
		// as a failure (#136). The record exists and is unreadable-name — say
		// that instead (spec §2: never dress an id up as a name).
		const fallbackTitle = deriveFallbackTitle(counterparty);
		const recordTitle =
			card !== undefined && card.interpreted
				? { text: card.title, interpreted: true }
				: {
						text: fallbackTitle === counterparty.id ? 'unnamed record' : fallbackTitle,
						interpreted: false
					};
		for (const artifact of artifactsOf(counterparty)) {
			rows.push({
				id: artifact.id,
				artifact,
				recordId: counterpartyId,
				recordTitle,
				verb: event.content.trim(),
				bindingId: event.id,
				destination: subjectIsRoot ? 'subject' : 'counterparty'
			});
		}
	}
	return rows;
}

/** The title the app already shows for a record, through the shared
 * subject-title seam (card wins when interpreted, then the canvas tile,
 * then rule-5). A binding endpoint outside the admitted set has no event to
 * name, so it says so instead of dressing its id up as one. */
function titleOf(
	id: string,
	byId: ReadonlyMap<string, NostrEvent>,
	cards: ProductCard[],
	tiles: ReadonlyMap<string, NodeTile>
): string {
	const event = byId.get(id);
	if (event === undefined) return 'unnamed record';
	const text = subjectTitleOf(
		event,
		cards.find((c) => c.id === id),
		tiles.get(id)
	).text;
	return text === id ? 'unnamed record' : text;
}

/** ADR 0004: the curated list is the default admission view, but chain
 * construction/traversal stay on the full observed set (TR-7). A record the
 * list does not hold is still reachable when a trusted publisher bound it to
 * a listed one — this names that binding so the drawer can say so. `events`
 * is never filtered here; history and files stay full. */
function admittedViaOf(
	subjectId: string,
	subject: NostrEvent,
	events: NostrEvent[],
	coreEvents: CoreNostrEvent[],
	cards: ProductCard[],
	tiles: ReadonlyMap<string, NodeTile>,
	trust: TrustProvider | undefined
): AdmittedVia | null {
	// No provider means the default (unfiltered) admission view — nothing was
	// "reached through" a binding. A directly trusted record is the same case.
	if (trust === undefined || trust.isTrusted(subject.pubkey)) return null;
	for (const event of coreEvents) {
		if (scrutinyEventType(event) !== 'binding') continue;
		if (!trust.isTrusted(event.pubkey)) continue;
		const endpoints = bindingEndpoints(event);
		if (endpoints === undefined) continue;
		if (endpoints.rootId !== subjectId && endpoints.linkId !== subjectId) continue;
		const otherId = endpoints.rootId === subjectId ? endpoints.linkId : endpoints.rootId;
		const byId = new Map(events.map((e) => [e.id, e]));
		return {
			bindingId: event.id,
			publisherPubkey: event.pubkey,
			otherTitle: titleOf(otherId, byId, cards, tiles)
		};
	}
	return null;
}

/** The drawer's data contract. `events` is the session's observed set (the
 * store, never the facet-filtered view — ADR 0001); `cards` is the
 * interpretations cache's materialized face. `trust` is fabric's BRANDED
 * `TrustProvider` (D16), not a `Pick` of it: the brand is what makes
 * `{ isTrusted: trust.isTrusted }` fail to typecheck, so a detached method
 * cannot reach `isTrusted`'s private fields again (issue #219). Admission
 * decides the reason strip, not whether the dossier renders — a restored
 * Selection outside the trusted view still renders (CONTEXT). Returns null
 * only when the subject is not in the observed set at all. */
export function deriveDossier(
	subjectId: string,
	events: NostrEvent[],
	cards: ProductCard[],
	tiles: ReadonlyMap<string, NodeTile> = new Map(),
	trust?: TrustProvider
): Dossier | null {
	const subject = events.find((e) => e.id === subjectId);
	if (subject === undefined) return null;
	// One cast per boundary (fabric seam policy); helpers downstream consume
	// core's wire type, never re-cast.
	const coreEvents = events as unknown as CoreNostrEvent[];
	const coreSubject = subject as unknown as CoreNostrEvent;
	const type = scrutinyEventType(coreSubject);
	if (type !== 'product' && type !== 'metadata') return null;

	const card = cards.find((c) => c.id === subjectId);
	// One interpretation per subject, from whichever lane touched it: the card
	// lane paints products during a search fill, the node lane paints whatever
	// the canvas placed (§9 anatomy). A linked record has no card, so its title
	// and one-liner live in the tile — without this the drawer showed a record's
	// rule-5 title beside a canvas card carrying its AI text.
	const tile = tiles.get(subjectId);
	const cardTitle = card !== undefined && card.interpreted ? card.title : undefined;
	const interpreted = cardTitle !== undefined || tile !== undefined;
	const title = cardTitle ?? tile?.title ?? deriveFallbackTitle(subject);
	const snippet = (card !== undefined && card.interpreted ? card.snippet : undefined) ?? tile?.label;
	const resolution = resolve(subjectId, coreEvents);
	const retraction = retractionOf(coreSubject, coreEvents);
	const content = contentOf(resolution);
	const history = historyRows(subject, resolution, events, coreEvents);
	const files = fileRows(subjectId, events, coreEvents, cards);
	const identifiers = [...new Set(tagValues(subject, 'i'))];
	const admittedVia = admittedViaOf(
		subjectId,
		subject,
		events,
		coreEvents,
		cards,
		tiles,
		trust
	);

	return {
		subject,
		subjectType: type,
		retracted: retraction !== undefined,
		title: { text: title, interpreted },
		// §9 anatomy: the description line exists on both kinds now — a product's
		// card snippet, a record's node-tile label; an uninterpreted subject shows
		// no line at all rather than fabricated prose.
		snippet: interpreted ? snippet : undefined,
		identifiers,
		publisher: subject.pubkey,
		createdAt: subject.created_at,
		counts: { summary: identifiers.length, history: history.length, files: files.length },
		content,
		history,
		files,
		admittedVia
	};
}
