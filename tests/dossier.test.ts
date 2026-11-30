// Dossier derivation contract (issue #29a): the drawer's data layer must be
// deterministic over the admitted store — resolve() is the sole patch source
// (AGENTS.md hard rule), titles are cache-first with the card's exact rule-5
// fallback, the retraction pill row is protocol truth, and unknown i-prefixes
// pass through opaque (IR-4). AI never speaks here: the module takes no AI
// seam, so these tests are the §2 rule-1 conformance assertion for the
// drawer.

import { describe, expect, it } from 'vitest';
import {
	DELETION_KIND,
	buildBinding,
	buildMetadata,
	buildPatch,
	buildProduct,
	fencePatchPayload,
	resolve,
	type UnsignedEvent
} from '@scrutiny-fabric/core';
import { deriveDossier, historyRows, incomingFrom } from '$lib/dossier';
import { trust } from '$lib/trust-store.svelte';
import { BUNDLED_TRUSTED, createTrustProvider } from '$lib/trust';
import type { CoreNostrEvent, NostrEvent } from '$lib/fabric';
import type { ProductCard } from '$lib/pipeline/cards';

const AUTHOR = 'aa'.repeat(32);
const FOREIGN = 'bb'.repeat(32);

let seq = 0;
/** Builders return unsigned templates (D13) — tests mint throwaway ids. */
function signed(template: UnsignedEvent, pubkey = AUTHOR, id?: string): NostrEvent {
	return {
		id: id ?? `ev${(seq++).toString().padStart(4, '0')}`,
		pubkey,
		created_at: template.created_at,
		kind: template.kind,
		tags: template.tags as string[][],
		content: template.content,
		sig: '00'.repeat(64)
	};
}

function productRoot(content: string, indexers: string[] = [], id?: string): NostrEvent {
	return signed(buildProduct(content, 1000, indexers).template, AUTHOR, id ?? 'root');
}

function patchEvent(
	rootId: string,
	parentId: string,
	before: string,
	after: string,
	createdAt: number,
	pubkey = AUTHOR,
	id?: string
): NostrEvent {
	return signed(
		buildPatch({
			root: { id: rootId },
			reply: { id: parentId },
			before,
			after,
			createdAt
		}).template,
		pubkey,
		id
	);
}

function cardFor(event: NostrEvent, overrides: Partial<ProductCard> = {}): ProductCard {
	return {
		id: event.id,
		typeTag: 'scrutiny-product',
		createdAt: event.created_at,
		pubkey: event.pubkey,
		title: 'AI title',
		snippet: 'AI description',
		identifiers: [],
		retracted: false,
		boundMetadata: 0,
		files: 0,
		updates: 0,
		contentStart: event.content.slice(0, 200),
		interpreted: true,
		...overrides
	};
}

describe('resolve() is the sole patch source', () => {
	it('resolves content and chain rows through core, positions in order', () => {
		const root = productRoot('v1\n', [], 'root');
		const p1 = patchEvent('root', 'root', 'v1\n', 'v2\n', 2000, AUTHOR, 'p1');
		const p2 = patchEvent('root', 'p1', 'v2\n', 'v3\n', 3000, AUTHOR, 'p2');
		const d = deriveDossier('root', [root, p1, p2], [])!;
		expect(d.content.text).toBe('v3\n');
		expect(d.content.banner).toBeNull();
		expect(d.history.map((r) => [r.position, r.state])).toEqual([
			[0, 'root'],
			[1, 'applied'],
			[2, 'applied']
		]);
		// §2 rule 2: the count equals the rows rendered.
		expect(d.counts.history).toBe(d.history.length);
	});

	it('a halted chain freezes content and says so — never finished prose', () => {
		const root = productRoot('v1\n', [], 'root');
		const p1 = patchEvent('root', 'root', 'v1\n', 'v2\n', 2000, AUTHOR, 'p1');
		// Real H1 halt (T1 no-match): a well-formed diff against the wrong
		// baseline — the chain content at that point is 'v2\n', not 'other\n'.
		// (A payload-less patch is a protocol no-op that APPLIES; a missing
		// fence is not a halt.)
		const broken = signed(
			{
				kind: p1.kind,
				created_at: 3000,
				tags: [
					['t', 'scrutiny-fabric'],
					['t', 'scrutiny-v0.8.1'],
					['t', 'scrutiny-patch'],
					['e', 'root', '', 'root'],
					['e', 'p1', '', 'reply']
				],
				content: fencePatchPayload('--- a\n+++ b\n@@ -1 +1 @@\n-other\n+more\n')
			},
			AUTHOR,
			'p2'
		);
		const d = deriveDossier('root', [root, p1, broken], [])!;
		expect(d.content.text).toBe('v2\n');
		expect(d.content.banner).toContain('halted after 1 patch');
		expect(d.content.banner).not.toContain('stopped at limit');
		expect(d.history.map((r) => r.state)).toEqual(['root', 'applied', 'halted-here']);
	});

	it('a self-fork freezes at the shared parent; branches are non-canonical', () => {
		const root = productRoot('v1\n', [], 'root');
		const b1 = patchEvent('root', 'root', 'v1\n', 'left\n', 2000, AUTHOR, 'b1');
		const b2 = patchEvent('root', 'root', 'v1\n', 'right\n', 3000, AUTHOR, 'b2');
		const d = deriveDossier('root', [root, b1, b2], [])!;
		expect(d.content.banner).toContain('forked');
		expect(d.content.text).toBe('v1\n');
		const parent = d.history.find((r) => r.state === 'fork-parent');
		expect(parent?.id).toBe('root');
		const branches = d.history.filter((r) => r.state === 'fork-branch');
		expect(branches).toHaveLength(2);
		expect(branches.every((r) => !r.canonical)).toBe(true);
	});
});

describe('history rows state only what the admitted set holds (#165)', () => {
	it('a chain reference outside the admitted set is unobserved — never a blank author or epoch time', () => {
		const root = productRoot('v1\n', [], 'root');
		const p1 = patchEvent('root', 'root', 'v1\n', 'v2\n', 2000, AUTHOR, 'p1');
		const p2 = patchEvent('root', 'p1', 'v2\n', 'v3\n', 3000, AUTHOR, 'p2');
		// resolve() names p2 (it read the wider batch), but the admitted set
		// the drawer may show stops at p1 — the #166 join's shape, and today
		// the only way a referenced id can be absent from `events`.
		const resolution = resolve('root', [root, p1, p2] as unknown as CoreNostrEvent[]);
		const admitted = [root, p1];
		const rows = historyRows(root, resolution, admitted, admitted as unknown as CoreNostrEvent[]);

		const missing = rows.find((r) => r.id === 'p2');
		expect(missing).toBeDefined();
		expect(missing).toMatchObject({
			observed: false,
			position: 2,
			state: 'applied',
			canonical: true
		});
		// §2 rule 5: with no event there is no author and no time to show —
		// neither field exists on an unobserved row, so neither can be faked.
		expect(missing).not.toHaveProperty('author');
		expect(missing).not.toHaveProperty('createdAt');
		expect(missing).not.toHaveProperty('event');
		// §2 rule 2: the section count is the rows array's length, unobserved
		// rows included.
		expect(rows).toHaveLength(3);
	});
});

describe('cache-first title (never a drawer-private alternate)', () => {
	it('cache hit: the interpreted card title, sans-flagged', () => {
		const root = productRoot('raw content words here\n', ['cpe:2.3:h:x'], 'root');
		const d = deriveDossier('root', [root], [cardFor(root)])!;
		expect(d.title).toEqual({ text: 'AI title', interpreted: true });
		expect(d.snippet).toBe('AI description');
	});

	it('cache miss: the exact rule-5 the card shows — first i-tag', () => {
		const root = productRoot('raw content words here\n', ['cpe:2.3:h:x', 'cve:CVE-1'], 'root');
		const d = deriveDossier('root', [root], [])!;
		expect(d.title).toEqual({ text: 'cpe:2.3:h:x', interpreted: false });
		expect(d.snippet).toBeUndefined();
	});

	it('uninterpreted card in cache still yields the rule-5 lead-line title', () => {
		const root = productRoot('first five words of the content body\nignored second line\n', [], 'root');
		const d = deriveDossier('root', [root], [cardFor(root, { interpreted: false })])!;
		// rule-5 (#86): the record's own lead line (first line, 8-word cap) —
		// an i-tag alone collapsed distinct records about one subject.
		expect(d.title).toEqual({ text: 'first five words of the content body', interpreted: false });
	});

	it('unknown i-prefix passes through opaque (IR-4), verbatim in Summary', () => {
		const root = productRoot('x\n', ['zz9:opaque-namespace-value'], 'root');
		const d = deriveDossier('root', [root], [])!;
		expect(d.identifiers).toContain('zz9:opaque-namespace-value');
		expect(d.counts.summary).toBe(d.identifiers.length);
	});

	it('a linked record takes its title and one-liner from the node tile (§9 anatomy)', () => {
		const record = signed(
			buildMetadata('Vendor security notice — CVE-2019-15809 (Minerva).\n', 1000, ['cve:CVE-2019-15809']).template,
			AUTHOR,
			'm1'
		);
		const d = deriveDossier('m1', [record], [], new Map([
			['m1', { title: 'Minerva advisory from the vendor', typeToken: 'advisory', label: 'AT90SC ECDSA timing leak' }]
		]))!;
		expect(d.title).toEqual({ text: 'Minerva advisory from the vendor', interpreted: true });
		expect(d.snippet).toBe('AT90SC ECDSA timing leak');
	});

	it('a record no lane interpreted keeps the rule-5 face and shows no line', () => {
		const record = signed(
			buildMetadata('Vendor security notice — CVE-2019-15809 (Minerva).\n', 1000).template,
			AUTHOR,
			'm2'
		);
		const d = deriveDossier('m2', [record], [])!;
		expect(d.title.interpreted).toBe(false);
		expect(d.snippet).toBeUndefined();
	});
});

describe('retraction is protocol truth, not presentation', () => {
	it('honoured kind-5: red-pill subject plus its own History row', () => {
		const root = productRoot('v1\n', [], 'root');
		const deletion = signed(
			{
				kind: DELETION_KIND,
				created_at: 4000,
				tags: [['e', 'root']],
				content: 'withdrawn'
			},
			AUTHOR,
			'del'
		);
		const d = deriveDossier('root', [root, deletion], [])!;
		expect(d.retracted).toBe(true);
		const row = d.history.find((r) => r.state === 'retraction');
		expect(row?.id).toBe('del');
	});

	it('retraction row closes the canonical block, never the non-canonical group', () => {
		const root = productRoot('v1\n', [], 'root');
		const overlay = patchEvent('root', 'root', 'v1\n', 'hostile\n', 2000, FOREIGN, 'ov1');
		const deletion = signed(
			{ kind: DELETION_KIND, created_at: 4000, tags: [['e', 'root']], content: '' },
			AUTHOR,
			'del'
		);
		const d = deriveDossier('root', [root, overlay, deletion], [])!;
		const retractIdx = d.history.findIndex((r) => r.state === 'retraction');
		const firstNonCanonical = d.history.findIndex((r) => !r.canonical);
		expect(retractIdx).toBeGreaterThanOrEqual(0);
		expect(firstNonCanonical).toBeGreaterThan(-1);
		expect(retractIdx).toBeLessThan(firstNonCanonical);
	});

	it('foreign-author kind-5 is not honoured (DEL-1) — no pill, no row', () => {
		const root = productRoot('v1\n', [], 'root');
		const deletion = signed(
			{ kind: DELETION_KIND, created_at: 4000, tags: [['e', 'root']], content: '' },
			FOREIGN,
			'del'
		);
		const d = deriveDossier('root', [root, deletion], [])!;
		expect(d.retracted).toBe(false);
		expect(d.history.some((r) => r.state === 'retraction')).toBe(false);
	});
});

describe('files rows mirror the seam edge semantics', () => {
	it('provenance reads as a sentence naming the record (#136/#141)', () => {
		// The owner's read of this line, verbatim from the 2026-10-19 review:
		// "this error means that it's wrong" — a bare arrow fragment with a
		// hash-like token beside it reads as a failure, not as provenance.
		const root = signed(
			{
				kind: 1,
				created_at: 1000,
				tags: [
					['t', 'scrutiny-fabric'],
					['t', 'scrutiny-v0.8.1'],
					['t', 'scrutiny-product'],
					['imeta', 'url https://x.test/st.pdf', 'alt Security Target']
				],
				content: 'prod\n'
			},
			AUTHOR,
			'root'
		);
		const meta = signed(
			{
				kind: root.kind,
				created_at: 1500,
				tags: [
					['t', 'scrutiny-fabric'],
					['t', 'scrutiny-v0.8.1'],
					['t', 'scrutiny-metadata'],
					['i', 'cert:BSI-1'],
					['imeta', 'url https://x.test/r.pdf', 'alt Certification Report']
				],
				content: 'Certification Report'
			},
			AUTHOR,
			'meta1'
		);
		const binding = signed(
			buildBinding({ id: 'root' }, { id: 'meta1' }, 'documents', 1600).template,
			AUTHOR,
			'bind1'
		);
		const d = deriveDossier('root', [root, meta, binding], [])!;
		const own = d.files.find((r) => r.recordId === 'root')!;
		const bound = d.files.find((r) => r.recordId === 'meta1')!;
		// The subject's own artifacts keep "this record" in the template (its
		// tiles are interpreted elsewhere), so the row carries NO title.
		expect(own.recordTitle).toBeNull();
		expect(incomingFrom(bound.recordTitle!)).toEqual({
			text: 'incoming from Certification Report',
			interpreted: false
		});
		// An AI-titled record keeps its sans voice inside the same sentence.
		const aiTitled = deriveDossier('meta1', [root, meta, binding], [cardFor(root)])!;
		const fromAi = aiTitled.files.find((r) => r.recordId === 'root')!;
		expect(incomingFrom(fromAi.recordTitle!)).toEqual({
			text: 'incoming from AI title',
			interpreted: true
		});
	});

	it('a nameless source record is named, never identified by its hex id (#136)', () => {
		// deriveFallbackTitle's last resort is the 64-hex event id (cards.ts:90),
		// which on the provenance line reads as an error token. The record IS
		// local — it simply carries no name, so say that (spec §2: name the
		// record, never dress an id up as one).
		const root = signed(
			{
				kind: 1,
				created_at: 1000,
				tags: [
					['t', 'scrutiny-fabric'],
					['t', 'scrutiny-v0.8.1'],
					['t', 'scrutiny-product'],
					['imeta', 'url https://x.test/st.pdf', 'alt Security Target']
				],
				content: 'prod\n'
			},
			AUTHOR,
			'root'
		);
		const nameless = signed(
			{
				kind: root.kind,
				created_at: 1500,
				tags: [
					['t', 'scrutiny-fabric'],
					['t', 'scrutiny-v0.8.1'],
					['t', 'scrutiny-metadata'],
					['imeta', 'url https://x.test/n.pdf', 'alt Datasheet']
				],
				content: ''
			},
			AUTHOR,
			'meta1'
		);
		const binding = signed(
			buildBinding({ id: 'root' }, { id: 'meta1' }, 'documents', 1600).template,
			AUTHOR,
			'bind1'
		);
		const d = deriveDossier('root', [root, nameless, binding], [])!;
		const row = d.files.find((r) => r.recordId === 'meta1')!;
		expect(row.recordTitle).toEqual({ text: 'unnamed record', interpreted: false });
		expect(incomingFrom(row.recordTitle!)).toEqual({
			text: 'incoming from unnamed record',
			interpreted: false
		});
	});

	it('product dossier rows: one per artifact, verb + provenance deep-link preserved (#77)', () => {
		// Root product carries its OWN imeta artifact — subject-own rows exist
		// (and in META1's dossier the root's rows are the cache-title voice).
		const root = signed(
			{
				kind: 1,
				created_at: 1000,
				tags: [
					['t', 'scrutiny-fabric'],
					['t', 'scrutiny-v0.8.1'],
					['t', 'scrutiny-product'],
					['imeta', 'url https://x.test/st.pdf', 'alt Security Target']
				],
				content: 'prod\n'
			},
			AUTHOR,
			'root'
		);
		const meta = signed(
			{
				kind: root.kind,
				created_at: 1500,
				tags: [
					['t', 'scrutiny-fabric'],
					['t', 'scrutiny-v0.8.1'],
					['t', 'scrutiny-metadata'],
					['i', 'cert:BSI-1'],
					['imeta', 'url https://x.test/r.pdf', 'alt Certification Report']
				],
				content: 'Certification Report'
			},
			AUTHOR,
			'meta1'
		);
		const binding = signed(
			buildBinding({ id: 'root' }, { id: 'meta1' }, 'documents', 1600).template,
			AUTHOR,
			'bind1'
		);
		// Root dossier: subject-own artifact first ("this record"),
		// then the bound record's artifact with verb + destination.
		const d = deriveDossier('root', [root, meta, binding], [])!;
		expect(d.files).toHaveLength(2);
		expect(d.files[0]).toMatchObject({
			recordId: 'root',
			recordTitle: null,
			verb: null,
			destination: 'subject',
			artifact: { url: 'https://x.test/st.pdf', label: 'Security Target' }
		});
		expect(d.files[1]).toMatchObject({
			verb: 'documents',
			destination: 'subject',
			recordId: 'meta1'
		});
		expect(d.files[1].artifact).toMatchObject({
			url: 'https://x.test/r.pdf',
			label: 'Certification Report'
		});
		expect(d.counts.files).toBe(2);

		// Metadata dossier (meta1 AS subject): its OWN artifact lists first,
		// "this record" (recordTitle null, verb null), destination 'subject'.
		const m = deriveDossier('meta1', [root, meta, binding], [])!;
		expect(m.subjectType).toBe('metadata');
		expect(m.files[0]).toMatchObject({
			recordId: 'meta1',
			recordTitle: null,
			verb: null,
			destination: 'subject'
		});
		expect(m.files[0].artifact.url).toBe('https://x.test/r.pdf');

		// The bound product's artifact rows share the recordTitle voice:
		// cache hit → AI title sans; miss → rule-5 mono (never a second vocabulary).
		expect(m.files[0].artifact).toBeDefined();
		const cached = deriveDossier('meta1', [root, meta, binding], [cardFor(root)])!;
		expect(cached.files.find((r) => r.recordId === 'root')?.recordTitle).toEqual({
			text: 'AI title',
			interpreted: true
		});
	});

	it('foreign overlay lands non-canonical with its §7.3 state word', () => {
		const root = productRoot('v1\n', [], 'root');
		const overlay = patchEvent('root', 'root', 'v1\n', 'hostile\n', 2000, FOREIGN, 'ov1');
		const d = deriveDossier('root', [root, overlay], [])!;
		expect(d.content.text).toBe('v1\n');
		const row = d.history.find((r) => r.state === 'overlay');
		expect(row).toBeDefined();
		expect(row?.canonical).toBe(false);
		expect(['clean', 'conflict', 'stale', 'orphaned', 'unclassified']).toContain(
			row?.overlayState
		);
	});
});

describe('store-level honesty guards', () => {
	it('subjects outside the admitted set have no dossier at all', () => {
		expect(deriveDossier('ghost', [], [])).toBeNull();
	});

	it('a counterparty outside the admitted set contributes NO rows — unreadable artifacts, never fabricated (#77)', () => {
		const root = productRoot('prod\n', [], 'root');
		const binding = signed(
			buildBinding({ id: 'root' }, { id: 'absent-meta' }, 'documents', 1600).template,
			AUTHOR,
			'bind1'
		);
		const d = deriveDossier('root', [root, binding], [])!;
		expect(d.files).toEqual([]);
		expect(d.counts.files).toBe(0);
	});
});

// ADR 0004 / spec §3/§9: the curated list is the DEFAULT admission view, but a
// record the list does not hold is still reachable through a trusted
// publisher's binding. The drawer says so; direct-trust records say nothing.
// Chain construction and traversal stay on the full observed set (TR-7).
describe('admittedVia — the trusted list’s binding path', () => {
	const trustedOnly = (pubkey: string) => pubkey === AUTHOR;

	function product(id: string, pubkey = FOREIGN): NostrEvent {
		return signed(buildProduct(`${id} body\n`, 1000).template, pubkey, id);
	}
	function metadata(id: string, pubkey = FOREIGN): NostrEvent {
		return signed(buildMetadata(`${id} body\n`, 1200).template, pubkey, id);
	}
	function binding(
		rootId: string,
		linkId: string,
		pubkey = AUTHOR,
		id = 'bind'
	): NostrEvent {
		return signed(buildBinding({ id: rootId }, { id: linkId }, 'documents', 1500).template, pubkey, id);
	}

	it('accepts the branded provider as the oracle and names the bundled binding path', () => {
		const root = product('root');
		const meta = metadata('md');
		const bundled = BUNDLED_TRUSTED.publishers[0]!.pubkey;
		const bind = binding('root', 'md', bundled);
		const d = deriveDossier('md', [root, meta, bind], [], new Map(), trust.provider)!;
		expect(d.admittedVia?.publisherPubkey).toBe(bundled);
	});

	it('admission never nulls a dossier: an observed subject outside the view still derives (#219)', () => {
		const root = product('root');
		const d = deriveDossier('root', [root], [], new Map(), createTrustProvider(() => false, 1));
		expect(d).not.toBeNull();
		expect(d?.admittedVia).toBeNull();
	});

	it('a detached isTrusted cannot satisfy deriveDossier’s oracle (issue #219)', () => {
		// @ts-expect-error — deriveDossier takes fabric's branded
		// TrustProvider (D16), not a method shape, so a bare function object
		// must not typecheck against the real signature.
		const result = deriveDossier('root', [], [], new Map(), { isTrusted: trust.isTrusted });
		expect(result).toBeNull();
	});

	it('a direct subject yields null — the strip is only for reached records', () => {
		const root = product('root', AUTHOR);
		const d = deriveDossier('root', [root], [], new Map(), createTrustProvider(trustedOnly, 0))!;
		expect(d.admittedVia).toBeNull();
	});

	it('a binding-reached subject names the binding, its trusted author, and the other title', () => {
		const root = product('root');
		const meta = metadata('md');
		const bind = binding('root', 'md', AUTHOR, 'b1');
		const cards = [
			cardFor(root, { title: 'Infineon TPM' }),
			cardFor(meta, { typeTag: 'scrutiny-metadata', title: 'CVE-2017-15361' })
		];

		const d = deriveDossier('md', [root, meta, bind], cards, new Map(), createTrustProvider(trustedOnly, 0))!;
		expect(d.admittedVia).toEqual({
			bindingId: 'b1',
			publisherPubkey: AUTHOR,
			otherTitle: 'Infineon TPM'
		});

		// The path is symmetric: the product side names the metadata record.
		const p = deriveDossier('root', [root, meta, bind], cards, new Map(), createTrustProvider(trustedOnly, 0))!;
		expect(p.admittedVia).toMatchObject({ bindingId: 'b1', otherTitle: 'CVE-2017-15361' });
	});

	it('a binding authored outside the list is not a path', () => {
		const root = product('root');
		const meta = metadata('md');
		const bind = binding('root', 'md', FOREIGN, 'b1');
		const d = deriveDossier('md', [root, meta, bind], [], new Map(), createTrustProvider(trustedOnly, 0))!;
		expect(d.admittedVia).toBeNull();
	});

	it('a binding that does not touch the subject is not a path', () => {
		const root = product('root', FOREIGN);
		const other = product('other');
		const meta = metadata('md');
		const bind = binding('other', 'md', AUTHOR, 'b1');
		const d = deriveDossier('root', [root, other, meta, bind], [], new Map(), createTrustProvider(trustedOnly, 0))!;
		expect(d.admittedVia).toBeNull();
	});

	it('no trust provider means the default view — nothing was reached through', () => {
		const root = product('root');
		const meta = metadata('md');
		const bind = binding('root', 'md');
		const d = deriveDossier('md', [root, meta, bind], [])!;
		expect(d.admittedVia).toBeNull();
	});

	it('events are never filtered: chain and files stay on the full observed set', () => {
		const root = product('root', FOREIGN);
		// FOREIGN's own patch applies — the subject's chain is untrusted but real.
		const p1 = patchEvent('root', 'root', 'root body\n', 'patched\n', 2000, FOREIGN, 'p1');
		const meta = metadata('md');
		const bind = binding('root', 'md');
		const d = deriveDossier('root', [root, p1, meta, bind], [], new Map(), createTrustProvider(trustedOnly, 0))!;
		expect(d.content.text).toBe('patched\n');
		expect(d.history.map((r) => r.state)).toEqual(['root', 'applied']);
		expect(d.admittedVia).toMatchObject({ bindingId: 'bind', publisherPubkey: AUTHOR });
	});
});
