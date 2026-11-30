// Session-surface scenes (issue #219): the page that carries graph + drawer +
// chat. The share route is the deterministic way in without a search run.
// One scene proves the trusted path (fixture key added through the real
// editor); one proves the honest untrusted empty state — the surface that
// dde25bc left blank.

import { encodeShareNevent } from '../../src/lib/share/deep-link.ts';
import type { Scene } from '../capture.ts';
import { loadFixture } from '../fixtures.ts';
import { CHAINS_TAG } from '../seed/chains.ts';
import { trustFixturePublisher, waitGraphFrozen } from './common.ts';

const chains = loadFixture('chains');
const root = chains.find((event) =>
	event.tags.some(([key, value]) => key === 't' && value === 'scrutiny-product')
);
if (root === undefined) throw new Error('chains fixture has no product root');
const HINT = 'ws://relay-a.test';
const shareUrl = `/event/${encodeShareNevent(root, [HINT])}`;

export function sessionScenes(): Scene[] {
	return [
		{
			id: 'session-shared-trusted',
			relays: [{ host: 'relay-a.test', events: chains }],
			async run({ page, url }) {
				await trustFixturePublisher(page, url, { persist: true });
				await page.goto(`${url}${shareUrl}`);
				await page.locator('.stage').waitFor();
				await page.locator('.scrutiny-node').first().waitFor();
				await waitGraphFrozen(page);
			},
			expect: [CHAINS_TAG, 'Shared product']
		},
		{
			id: 'session-shared-untrusted',
			relays: [{ host: 'relay-a.test', events: chains }],
			async run({ page, url }) {
				await page.goto(`${url}${shareUrl}`);
				await page.locator('[data-session-trusted-empty]').waitFor();
				const count = Number(await page.locator('[data-outside-count]').innerText());
				if (!Number.isInteger(count) || count <= 0) {
					throw new Error(`outside-the-trusted-view count is ${count}`);
				}
				// CONTEXT: a restored Selection still renders its dossier, with
				// the reason named. The share selects its root, so the drawer
				// must show both the admission strip and the dossier body.
				await page.locator('[data-selection-outside-trust]').waitFor();
				const drawer = page.getByRole('region', { name: 'Detail drawer' });
				await drawer.getByText(CHAINS_TAG, { exact: false }).first().waitFor();
			},
			expect: [
				'No products or linked records in this session are inside the trusted view.',
				'outside the trusted view'
			]
		}
	];
}
