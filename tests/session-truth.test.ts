// Session-surface admission readouts (issue #219 review): the two counts
// answer different questions, and the session's "outside the trusted view"
// state must follow what the canvas can draw — not how many EVENTS the
// trusted view happens to admit (fabric TR-2 credits a listed author's
// Binding even when both endpoints are foreign).

import { describe, expect, it } from 'vitest';
import type { NostrEvent } from '$lib/fabric';
import {
	hiddenEventCount,
	hiddenRecordCount,
	selectionOutsideTrust,
	trustedViewEmpty
} from '$lib/session-truth';

type Kind = 'product' | 'metadata' | 'binding' | 'patch';

function event(id: string, type?: Kind): NostrEvent {
	return {
		id,
		pubkey: 'aa'.repeat(32),
		created_at: 1000,
		kind: 1,
		content: '',
		sig: '00'.repeat(64),
		tags: type === undefined ? [] : [['t', `scrutiny-${type}`]]
	};
}

const admittedOf = (...events: NostrEvent[]): Set<string> =>
	new Set(events.map((candidate) => candidate.id));

describe('hiddenEventCount — spec §3’s results header', () => {
	it('counts every hidden event, bindings included', () => {
		const product = event('p', 'product');
		const binding = event('b', 'binding');
		expect(hiddenEventCount([product, binding], admittedOf(product))).toBe(1);
	});

	it('equals the size difference the header used before (#219 review)', () => {
		const observed = [event('p', 'product'), event('b', 'binding'), event('x', 'patch')];
		expect(hiddenEventCount(observed, admittedOf(observed[0]!))).toBe(2);
	});
});

describe('trustedViewEmpty — what the canvas can draw', () => {
	it('an admitted binding alone does not end the empty state (#219)', () => {
		const observed = [event('p', 'product'), event('m', 'metadata'), event('b', 'binding')];
		const admitted = admittedOf(observed[2]!);
		expect(hiddenRecordCount(observed, admitted)).toBe(2);
		expect(trustedViewEmpty(observed, admitted)).toBe(true);
	});

	it('one admitted record ends it', () => {
		const observed = [event('p', 'product'), event('m', 'metadata'), event('b', 'binding')];
		const admitted = admittedOf(observed[0]!, observed[2]!);
		expect(trustedViewEmpty(observed, admitted)).toBe(false);
	});

	it('a session with no drawable records is not "outside the trusted view"', () => {
		const binding = event('b', 'binding');
		expect(trustedViewEmpty([binding], admittedOf(binding))).toBe(false);
		expect(hiddenRecordCount([binding], admittedOf())).toBe(0);
	});

	it('an untyped event is not a drawable record', () => {
		expect(hiddenRecordCount([event('u')], admittedOf())).toBe(0);
	});
});

describe('selectionOutsideTrust — admission, never absence', () => {
	it('an observed but hidden Selection is admission', () => {
		const observed = [event('p', 'product')];
		expect(selectionOutsideTrust(observed, admittedOf(), 'p')).toBe(true);
	});

	it('an admitted Selection is not', () => {
		const observed = [event('p', 'product')];
		expect(selectionOutsideTrust(observed, admittedOf(observed[0]!), 'p')).toBe(false);
	});

	it('a Selection this session never observed is absent, not admission', () => {
		expect(selectionOutsideTrust([event('p', 'product')], admittedOf(), 'ghost')).toBe(false);
	});

	it('no Selection is not admission', () => {
		expect(selectionOutsideTrust([event('p', 'product')], admittedOf(), null)).toBe(false);
	});
});
