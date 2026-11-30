<script lang="ts">
	/* APP SHELL (issue #10, spec §9): three retractable columns —
	 * frameless sessions rail · center canvas swapping search → results →
	 * session (results arrives with the query pipeline, spec §11 step 2)
	 * with the DetailDrawer below the canvas · chat column resident only
	 * while a session is open. */

	import { handleShellKeydown, isTypingTarget, shell } from '$lib/shell.svelte';
	import { fillNote, investigation } from '$lib/investigation.svelte';
	import { deriveDossier } from '$lib/dossier';
	import { deriveNavTrail, type AscendTarget, type NavAction } from '$lib/nav';
	import { subjectTitleOf } from '$lib/graph/subject-graph';
	import {
		EMPTY_RESULTS_SCROLL,
		captureResultsScroll as captureScrollMemory,
		restoreResultsScroll,
		type ResultsScrollMemory
	} from '$lib/scroll-memory';
	import { tick } from 'svelte';
	import { settings } from '$lib/settings.svelte';
	import { trust } from '$lib/trust-store.svelte';
	import SearchHero from '$lib/components/ui/SearchHero.svelte';
	import TaskTrace from '$lib/components/ui/TaskTrace.svelte';
	import ResultCard from '$lib/components/ui/ResultCard.svelte';
	import FacetRail from '$lib/components/ui/FacetRail.svelte';
	import NoticeBanner from '$lib/components/ui/NoticeBanner.svelte';
	import TranslateWait from '$lib/components/ui/TranslateWait.svelte';
	import ResultsEmpty from '$lib/components/ui/ResultsEmpty.svelte';
	import ResultsError from '$lib/components/ui/ResultsError.svelte';
	import { applyFacets, cohortLine } from '$lib/pipeline/cards';
	import { aggregatePerRelay, degradedBannerText } from '$lib/relay-readout';
	import type { PipelineNotice } from '$lib/pipeline';
	import {
		afterSemantics,
		iTagSelections,
		semanticGroups,
		visibleCards
	} from '$lib/results';
	import SidebarRecents from '$lib/components/ui/SidebarRecents.svelte';
	import DetailDrawer from '$lib/components/shell/DetailDrawer.svelte';
	import GraphCanvas from '$lib/components/graph/GraphCanvas.svelte';
	import ChatColumn from '$lib/components/shell/ChatColumn.svelte';
	import SettingsDialog from '$lib/components/shell/SettingsDialog.svelte';
	import BreadcrumbBar from '$lib/components/shell/BreadcrumbBar.svelte';
	import { chat } from '$lib/chat.svelte';
	import type { ProviderOverrideInput } from '$lib/ai/provider';
	import { bestIdentifier } from '$lib/ai/projector';
	import { subjectGrounding, type NostrEvent } from '$lib/fabric';
	import {
		hiddenEventCount,
		hiddenRecordCount,
		selectionOutsideTrust,
		trustedViewEmpty
	} from '$lib/session-truth';
	import { searchTallyLabel, showsStageWait } from '$lib/trace';

	let centerHeight = $state(0);
	/** The bar persists across the results↔session hop; the focus target
	 * after an ascend lives on it (issue #142). */
	let breadcrumbBar = $state<{ focusAfterAscend: () => void } | null>(null);

	// — Results surface derivations (#38) —
	// i-tag filter first, then the semantic axes (type/status/interpretation,
	// BIBLE J2): the same OR-within/AND-across rule applies both (spec §3).
	const semanticFiltered = $derived.by(() => {
		const session = investigation.result;
		if (session === null) return { events: [], cards: [] };
		const tagSel = iTagSelections(investigation.selections);
		const taggedEvents = applyFacets(investigation.admittedEvents, tagSel);
		const taggedCards = visibleCards(
			investigation.admittedEvents,
			tagSel,
			investigation.admittedCards
		);
		return afterSemantics(taggedEvents, taggedCards, investigation.selections);
	});
	const viewCards = $derived(semanticFiltered.cards);
	const viewEvents = $derived(semanticFiltered.events);
	/** Zero-product surfaces (a metadata-only search/share) still have a real
	 * graph to open. The persisted/re-anchored subject wins; otherwise the
	 * first admitted event becomes the entry anchor on demand. */
	const graphEntry = $derived.by(() => {
		if (investigation.graphSubjectId !== null) return investigation.graphSubjectId;
		// The entry anchor exists for a session that settled NO product cards
		// (a metadata-only share/search). A facet that hides every card is not
		// that case: products exist, the user just filtered them away.
		if (investigation.admittedCards.length !== 0 || investigation.result === null) return null;
		return investigation.admittedEvents[0]?.id ?? null;
	});
	// Cards render while the fill lands (issue #59): the per-chunk paint
	// needs the product surface live DURING fillInChunks, and a mid-fill
	// card's sweep (driven by investigation.pending, issue #82) has no
	// meaning on the skeleton surface this gate used to keep up. Card-gap
	// (issue #118): the run's presence is the OBSERVER's gate — the card
	// list itself keys on railLive below, because real cards may mount only
	// at the post-context merge (an orphan-metadata-only search assembles
	// zero PRE-context cards, so skeleton-keyed blocks MORPH into card
	// blocks without remounting — their data-card-id appears with no fresh
	// IntersectionObserver notification; the observer effect tracks that
	// flip and re-sweeps, or those visible cards would never arm until a
	// scroll reunion).
	const runLive = $derived(investigation.result !== null);
	const railLive = $derived(runLive && viewCards.length > 0);

	// — Lazy fill (issue #106): the DOM half of the next-N prefetch —
	// The results surface owns the elements; the store owns the policy
	// (armChunk → the claim gate in fillInChunks). While a RUN is live on
	// this surface, an IntersectionObserver rooted on the results scroller
	// arms each card's chunk ~2 screenfuls BEFORE the card scrolls into
	// view (rootMargin '200% 0px' — vertical only, and symmetric because
	// scroll-BACK into a never-armed region must fill just as instantly as
	// scroll-forward; arming is sticky in the store, so the extra direction
	// costs nothing steady-state).
	// Gating on the RUN, never on `filling` (cycle model, owner blocker
	// 2026-09-28): a fill cycle EXITS when nothing armed-with-work remains
	// (filling goes false) and a new arm starts the next cycle — an
	// observer torn down with the cycle could never fire that arm. The
	// observer lives as long as the surface holds the run's cards; an arm
	// with no claimable work is a no-op in the store, so a settled run's
	// scroll events cost nothing.
	let resultsScroller = $state<HTMLDivElement | null>(null);
	// In-app stack (issue #142): the results scroller unmounts on the session
	// hop, so the DOM cannot hold its position. The memory is keyed by
	// session and anchored to the first visible card ($lib/scroll-memory).
	let resultsScroll: ResultsScrollMemory = EMPTY_RESULTS_SCROLL;
	/** True while the restore is writing scrollTop: the browser fires scroll
	 * events for those writes (and for its own scroll anchoring), and a
	 * capture there would overwrite the target with a clamped intermediate. */
	let restoringScroll = false;

	function captureResultsScroll(): void {
		if (resultsScroller === null || restoringScroll) return;
		resultsScroll = captureScrollMemory(resultsScroller, shell.session?.id ?? null);
	}
	let cardObserver: IntersectionObserver | null = null;
	$effect(() => {
		// runLive tracks the run's presence, railLive the skeleton→card
		// MORPH flip (issue #118 — re-sweep arms the morphed wrappers);
		// void keeps the $state reads tracked without branching on either.
		void runLive;
		void railLive;
		if (investigation.result === null || resultsScroller === null) return;
		// Ancient browser without IntersectionObserver: degrade to the
		// pre-#106 eager fill by arming the whole cohort — never starve
		// cards silently.
		if (typeof IntersectionObserver === 'undefined') {
			for (const el of resultsScroller.querySelectorAll('[data-card-id]')) {
				const id = el.getAttribute('data-card-id');
				if (id !== null) investigation.armChunk(id);
			}
			return;
		}
		const scroller = resultsScroller;
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					const id = entry.target.getAttribute('data-card-id');
					if (id !== null) investigation.armChunk(id);
					// Arming is sticky — once armed, watching buys nothing.
					observer.unobserve(entry.target);
				}
			},
			{ root: scroller, rootMargin: '200% 0px' }
		);
		cardObserver = observer;
		// Wrappers can mount before this effect runs (the fill starts in the
		// same flush the cards paint) — sweep what's already mounted; later
		// mounts and re-registers arrive through use:observeCard below.
		for (const el of scroller.querySelectorAll('[data-card-id]')) observer.observe(el);
		return () => {
			observer.disconnect();
			if (cardObserver === observer) cardObserver = null;
		};
	});
	// Restore the captured position when the results surface remounts
	// (issue #142). Captures are muted until the last write, because the
	// browser's own scroll events for these writes would otherwise feed a
	// clamped intermediate back in as the target. The anchor card is
	// re-aligned on the next two frames, after the list's heights settle.
	$effect(() => {
		const el = resultsScroller;
		const sessionId = shell.session?.id ?? null;
		if (el === null) return;
		// Another session's position is not this surface's position (and
		// muting captures for its frames would be pointless).
		if (resultsScroll.sessionId !== sessionId) return;
		restoringScroll = true;
		const restore = () => {
			restoreResultsScroll(el, resultsScroll, sessionId);
		};
		restore();
		let frame = requestAnimationFrame(() => {
			restore();
			frame = requestAnimationFrame(() => {
				restore();
				restoringScroll = false;
			});
		});
		return () => {
			cancelAnimationFrame(frame);
			restoringScroll = false;
		};
	});
	// Ref action (same convention as GraphCanvas's registerWrapper): card
	// wrappers register with the live observer across keyed-each rebuilds
	// and facet-driven list swaps. A no-op while no fill owns an observer —
	// the effect's sweep above observes already-mounted wrappers when a
	// fill starts.
	function observeCard(el: HTMLElement) {
		cardObserver?.observe(el);
		return {
			destroy() {
				cardObserver?.unobserve(el);
			}
		};
	}
	const railGroups = $derived.by(() => {
		if (investigation.result === null) return investigation.facetGroups;
		return [
			...semanticGroups(investigation.admittedEvents, investigation.admittedCards),
			...investigation.admittedFacetGroups
		];
	});
	const cohort = $derived(viewCards.length === 0 ? '' : cohortLine(viewCards, viewEvents));
	/** Every observed event the trusted view hides — spec §3's results
	 * header count (`$lib/session-truth`, same number on both surfaces). */
	const outsideTrust = $derived(
		hiddenEventCount(investigation.result?.admitted ?? [], investigation.admittedIds)
	);
	/** Product/metadata records the view hides — what the session surface
	 * counts, because it is what its canvas could draw. */
	const outsideTrustRecords = $derived(
		hiddenRecordCount(investigation.result?.admitted ?? [], investigation.admittedIds)
	);
	/** The session owns drawable records but the trusted view admits none:
	 * the canvas is empty for admission, not for eviction (issue #219). */
	const sessionTrustedEmpty = $derived(
		investigation.sessionId === shell.session?.id &&
			trustedViewEmpty(investigation.result?.admitted ?? [], investigation.admittedIds)
	);
	/** Observed by THIS session but hidden by the view: the drawer names
	 * admission as the reason and still renders the dossier (CONTEXT). A
	 * selection outside the observed set is absent, not admission. */
	const selectedOutsideTrust = $derived(
		selectionOutsideTrust(
			investigation.result?.admitted ?? [],
			investigation.admittedIds,
			investigation.selectedEventId
		)
	);

	// — Dossier derivations (#29a) —
	// Store-level selection (ADR 0001): the dossier resolves against the
	// observed set, so facet filtering can never make evidence vanish.
	// Admission is not a filter either: a restored Selection whose record is
	// outside the trusted view still renders, with the reason named by the
	// drawer (CONTEXT, issue #219). deriveDossier returns null only when the
	// subject is absent from the observed set.
	const dossier = $derived.by(() => {
		const id = investigation.selectedEventId;
		const session = investigation.result;
		if (id === null || session === null) return null;
		return deriveDossier(
			id,
			session.admitted,
			investigation.cards,
			investigation.nodeTiles,
			trust.provider
		);
	});
	/** The surface a subject renders on decides visibility: product subjects
	 * are visible iff their CARD survives the filters (the
	 * interpretation/semantic axes touch cards, not events), metadata
	 * subjects iff their event survives. */
	// ADR 0001's companion announcement: persistence is never silent.
	function hiddenByFilters(id: string | null): boolean {
		if (id === null || Object.keys(investigation.selections).length === 0) return false;
		const isCardSubject = investigation.cards.some((c) => c.id === id);
		return isCardSubject
			? !viewCards.some((c) => c.id === id)
			: !viewEvents.some((e) => e.id === id);
	}
	const selectionHidden = $derived(
		dossier !== null && hiddenByFilters(investigation.selectedEventId)
	);
	/** A filter banner is only honest when admission is not the reason:
	 * the visible set already excludes a trust-hidden record, so the
	 * "hidden by the current filter" line would offer a clear that cannot
	 * restore it (review finding — both states read as one). */
	const selectionFiltered = $derived(selectionHidden && !selectedOutsideTrust);
	/** The results ring follows the CARD (the graph anchor), not the drawer
	 * selection. A filtered-out anchor gets its own announcement, separate
	 * from the selected event's banner in the drawer. */
	const anchorHidden = $derived(hiddenByFilters(investigation.graphSubjectId));

	// Session-surface honesty gate (#29b): the canvas AND the drawer derive
	// from the LIVE investigation store. Reopening an older session while a
	// run lives in memory must not paint that other run's evidence under
	// this session's title — the same identity rule the chat's grounding
	// gate holds (ADR 0002); older sessions replay in a future slice.
	const sessionOwnsRun = $derived(
		investigation.sessionId === shell.session?.id && investigation.result !== null
	);

	// — In-app step stack (issue #142) —
	// Results [section] › question [Results] › anchor card [current]. The
	// card is the GRAPH ANCHOR, not the drawer selection: a canvas click
	// moves the drawer/ring only (#159), while a product picked outside the
	// map re-anchors. The label is the graph node's existing title (card,
	// cached node tile, else the rule-5 fallback) so the bar and the card
	// name it identically; the bar never calls AI.
	// Gated on session ownership for the same reason the canvas is: a foreign
	// run's title must never paint under this session's heading. A session
	// surface without its own run is the honest placeholder (#83) — it has no
	// Results of its own to promise, so neither the bar nor Esc may leave for
	// results (that surface would paint whatever run is still in memory under
	// this session's title).
	function nodeTitleOf(id: string | null) {
		const session = investigation.result;
		if (id === null || session === null) return null;
		const event = investigation.admittedEvents.find((e) => e.id === id);
		if (event === undefined) return null;
		return subjectTitleOf(
			event,
			investigation.admittedCards.find((c) => c.id === id),
			investigation.nodeTiles.get(id)
		);
	}
	const anchorTitle = $derived(sessionOwnsRun ? nodeTitleOf(investigation.graphSubjectId) : null);
	const subjectTitle = $derived(anchorTitle?.text ?? null);
	const subjectMono = $derived(anchorTitle !== null && !anchorTitle.interpreted);
	// The chevron's previous-card label; null means the history is empty and
	// the back target is Results.
	const previousAnchorTitle = $derived.by(() => {
		const frame = investigation.anchorHistory.at(-1);
		return frame === undefined ? null : (nodeTitleOf(frame.anchorId)?.text ?? null);
	});
	const trail = $derived(
		shell.view === 'session' && !sessionOwnsRun
			? null
			: deriveNavTrail({
					view: shell.view,
					sessionTitle: shell.session?.title ?? null,
					subjectTitle,
					subjectMono,
					previousAnchorTitle
				})
	);
	// The drawer may grow until the canvas keeps a usable strip. The 44px
	// step bar sits above the canvas on the session surface too (#142), so
	// the strip floor is measured below it.
	const drawerMax = $derived(
		Math.max(
			240,
			centerHeight - 120 - (shell.view === 'session' && trail !== null ? 44 : 0)
		)
	);

	// — Chat lifecycle (issue #30) —
	// Session-following hydration; both directions route through the store so
	// an in-flight stream is guaranteed aborted (spec §8 "abort on
	// navigation away"): a session switch aborts inside hydrate(), closing
	// the session (or going home) aborts inside reset().
	$effect(() => {
		const id = shell.session?.id;
		if (id !== undefined) void chat.hydrate(id);
		else chat.reset();
	});
	// The unread dot clears when the column is actually visible.
	$effect(() => {
		if (shell.chatOpen) chat.unseen = false;
	});
	// #84's late-key refill is deliberately NOT an $effect: a condition that
	// spends user tokens is caused, not derived. Two explicit call sites own
	// it — restore()'s post-commit tail, and the SettingsDialog close below.
	// (Review H1: an ambient effect on this condition loops failed fills
	// forever — fill ends → filling flips → condition re-fires → re-fill.)
	// Asking needs THE OPEN SESSION's admitted set in memory (ADR 0002
	// grounding set) — sessionIdentity matters: an old session reopened while
	// a different run is live must never cite that run's events.
	const chatGrounded = $derived(
		investigation.sessionId === shell.session?.id && investigation.admittedEvents.length > 0
	);
	/** BYOK (spec §6): memory-only key, passed straight through. */
	const chatProvider = $derived.by((): ProviderOverrideInput | undefined =>
		settings.apiKey === ''
			? undefined
			: {
					baseUrl: settings.endpoint,
					model: settings.model,
					apiKey: settings.apiKey
				}
	);
	function askChat(question: string): void {
		// Same identity gate as chatGrounded — the composer disables first,
		// but the send closure must not trust the UI.
		const admitted =
			investigation.sessionId === shell.session?.id ? investigation.admittedEvents : [];
		// Grounding scope (user ruling 2026-09-17): with a card open the chat
		// answers about THAT card's cohort — the node, its one-hop neighbors,
		// their bindings and history legs. Without a selection the session's
		// full admitted set stays the grounding (ADR 0002).
		const selected = investigation.selectedEventId;
		const events = selected === null ? admitted : subjectGrounding(admitted, selected);
		const selectedEvent =
			selected === null ? undefined : admitted.find((e) => e.id === selected);
		const rootSummary =
			selectedEvent === undefined
				? (shell.session?.title ?? '')
				: (bestIdentifier(selectedEvent) ?? shell.session?.title ?? '');
		void chat.send(question, {
			events,
			rootSummary,
			provider: chatProvider
		});
	}

	/** Card click / Files-row deep-link / chat citation (BIBLE 678): select,
	 * open, land on session. A PRODUCT subject re-anchors the graph on it
	 * (#85, inside selectSubject); a metadata record moves ring + dossier
	 * only; the FIRST subject anchors whatever its kind (#29b ruling 4).
	 * Clicking the selected card again re-affirms (#29a ruling 10).
	 * `origin: 'results'` starts a fresh anchor history; drawer/chat opens
	 * remember the previous card for the chevron. */
	function openDossier(id: string, origin: 'results' | 'elsewhere' = 'elsewhere'): void {
		captureResultsScroll();
		if (origin === 'results') investigation.clearAnchorHistory();
		investigation.selectSubject(id, origin);
		enterSession();
		// §8.2 dossier context (#68/#75): patches and deletions are unreachable
		// by the search's discovery filters, so the dossier fetches them on open.
		void investigation.ensureSubjectContext(id);
	}
	/** Canvas node click (issue #159): drawer-only, the ruling GraphCanvas is
	 * built on ("Drawer-only click (6)"). The same selectSubject path would
	 * re-anchor a product to the map's subject and rebuild the tree the user
	 * is looking at — #85's re-anchor belongs to selections made OUTSIDE the
	 * map, where the canvas shows an unrelated neighborhood. */
	function selectNode(id: string): void {
		investigation.selectSubject(id, 'map');
		enterSession();
		void investigation.ensureSubjectContext(id);
	}
	/** Canvas-only deselect (#29b ruling 7): empty-pane click / Esc / the
	 * drawer's visible Clear control. */
	function clearSelection(): void {
		investigation.clearSelection();
		rememberCurrentView();
		// The drawer's Clear control unmounts with the selection; the bar's
		// next back control takes focus instead of dropping it on <body>
		// (spec §9 keyboard rule; issue #142 Esc contract).
		breadcrumbBar?.focusAfterAscend();
	}

	/** Persist the session's last center view/drawer state after every hop
	 * or drawer toggle; the rail and reload paths read it back. */
	function rememberCurrentView(): void {
		if (shell.view === 'results' || shell.view === 'session') {
			investigation.rememberView(shell.view, shell.drawerOpen);
		}
	}

	/** Land on the session surface with the drawer open, and persist it. */
	function enterSession(): void {
		shell.view = 'session';
		shell.drawerOpen = true;
		rememberCurrentView();
	}

	/** One-step ascend (issue #142): the chevron/Esc pops one anchor frame
	 * (previous card + its drawer selection) and otherwise returns to Results
	 * at the preserved scroll. The pressed control disappears at the new
	 * level, so focus lands on the bar's next back control, never <body>. */
	async function ascend(target: AscendTarget): Promise<void> {
		if (target === 'previous-anchor') {
			const frame = investigation.popAnchor();
			if (frame === null) {
				returnToResults();
			} else {
				investigation.restoreAnchor(frame.anchorId, frame.selectionId);
				enterSession();
				void investigation.ensureSubjectContext(frame.selectionId ?? frame.anchorId);
			}
		} else {
			returnToResults();
		}
		await tick();
		breadcrumbBar?.focusAfterAscend();
	}

	/** The question crumb is the real Results destination; `Results` itself
	 * is the section label outside the breadcrumb list. */
	async function goToCrumb(action: NavAction): Promise<void> {
		if (action === 'results') await ascend(action);
	}

	/** The zero-card results surface's graph hop (the `View graph` control):
	 * a metadata-only share/search has no product cards to click, so the
	 * graph opens on its entry anchor on demand — Results is the trail root,
	 * and the hop is remembered for the rail's re-open. */
	function openGraphFromResults(): void {
		// graphEntry is the entry anchor the button rendered for; it is null
		// again if the state changed between render and this click.
		if (graphEntry === null) return;
		if (investigation.graphSubjectId === null) {
			captureResultsScroll();
			investigation.clearAnchorHistory();
			investigation.selectSubject(graphEntry, 'results');
			shell.drawerOpen = true;
			void investigation.ensureSubjectContext(graphEntry);
		}
		shell.view = 'session';
		rememberCurrentView();
	}

	/** Session → results (issue #142). The card/selection survive as
	 * investigation state; the anchor history starts fresh because Results is
	 * the trail root. */
	function returnToResults(): void {
		investigation.clearAnchorHistory();
		shell.view = 'results';
		rememberCurrentView();
	}

	/** Rail re-open / reload restore: land on the view and drawer state the
	 * run record remembers for this session. */
	function landOnLastView(): void {
		shell.view = investigation.lastView;
		shell.drawerOpen = investigation.lastDrawerOpen;
	}

	/** Esc precedence (issue #142): the settings modal (inside
	 * handleShellKeydown) and any floating layer that already consumed the
	 * press stay first; then the drawer selection clears (the visible Clear
	 * button's keyboard twin); then the step stack ascends exactly one step.
	 * Typing targets keep Esc for their own dismissals. */
	function onShellKeydown(event: KeyboardEvent): void {
		if (
			event.key === 'Escape' &&
			!event.defaultPrevented &&
			!shell.settingsOpen &&
			!isTypingTarget(event.target) &&
			trail !== null
		) {
			if (shell.view === 'session' && investigation.selectedEventId !== null) {
				event.preventDefault();
				clearSelection();
				return;
			}
			if (trail.up !== null) {
				event.preventDefault();
				void ascend(trail.up);
				return;
			}
		}
		if (handleShellKeydown(event)) rememberCurrentView();
	}
	// A cold-open share paints no relay leg of its own; its receipts live in
	// recordedRelayReceipts (issue #131). The bar must not say "fetched 0"
	// when the record carries a real count.
	const fetched = $derived(
		investigation.slices.length > 0
			? investigation.slices.reduce((sum, s) => sum + s.received, 0)
			: investigation.recordedRelayReceipts.reduce((sum, r) => sum + r.received, 0)
	);
	const truncated = $derived(investigation.notices.some((n) => n.kind === 'truncated'));
	/** #164: the run's own search count, named in the bar ("N fetched via K
	 * searches") so a fallback-probe run reads as such — mono and
	 * machine-computed (spec §2 rule 6). Empty until translation settles:
	 * `start()` switches to the results view immediately, and "via 0
	 * searches" would sit on screen for the whole translate timeout. */
	const searchTally = $derived(searchTallyLabel(investigation.searches));
	/** Results bar ledger (BIBLE J2). The session bar shows it only when the
	 * run was relay-truncated: spec §9 requires the "relays may hold more"
	 * line whenever a limit was hit, and the session surface has no other
	 * place to say it. A complete run keeps the session bar wordless — the
	 * canvas has no fetch of its own. */
	const fetchedLine = $derived(
		`fetched ${fetched}${searchTally}${truncated ? ' · relays may hold more' : ''}`
	);
	// Owner ruling 2026-09-09: the 'N invalid skipped' ledger is removed from
	// the results surface (§4 line to follow via the docs ritual); the
	// pipeline still emits the notice — it surfaces only inside the trace's
	// literal layer.
	// §4 edge states: done with zero surfaced cards — either nothing matched
	// at all (relays confirmed searchable → honest "nothing matched") or the
	// facet selection narrowed everything away (filtered chip variant).
	// #164 acceptance: a question with no searchable terms yields zero
	// searches. The pane must name that, not blame the relays: zero searches
	// means nothing was asked, so "Nothing matched" would be a false claim
	// about the corpus (spec §2).
	const noTerms = $derived(
		investigation.result !== null &&
			investigation.error === null &&
			investigation.running === false &&
			investigation.searches.length === 0
	);
	const emptyDone = $derived(
		investigation.result !== null &&
			investigation.error === null &&
			(investigation.searches.length > 0 || noTerms) &&
			// The settle traversal (refreshSessionContext) runs while `running`
			// and can turn 0 cards into N: 'Nothing matched' must wait for the
			// honest end of the run, not paint mid-settle (#82 acceptance:
			// zero-results is a SETTLED fact, never an in-flight guess;
			// measured live — ROCA chip flashed the empty pane between
			// result-set and the 58-context arrival).
			investigation.running === false &&
			// A RESTORED session with evicted products is data loss, not a
			// zero-result search (spec §4 conflation): 'Nothing matched' would
			// lie about a partial frontier — the evicted footer line says it.
			(investigation.restoredEvicted === null || investigation.restoredEvicted === 0) &&
			viewCards.length === 0
	);
	// #91: the two stages with nothing to show — translate (one model round
	// trip, 30–60s cold) and fetch before the first slice admits an event.
	// The real skeleton cards take over from the first admitted event, so the
	// block never paints over them, and never on a settled run.
	const stageWait = $derived(
		showsStageWait(investigation.phase, investigation.running, investigation.skeletons.length)
	);
	const anyRelayOk = $derived(
		investigation.slices.some((s) => s.status === 'ok') || investigation.result !== null
	);
	// spec §4: all relays dead → error screen, never "no matches". Two shapes:
	// the run settled with an error before any relay answered (transport
	// throw), or every relay leg settled refused/timed out with zero events —
	// the latter reports the per-leg statuses instead of a false EmptyState.
	const allRefused = $derived(
		investigation.slices.length > 0 && !investigation.slices.some((s) => s.status === 'ok')
	);
	const relayDead = $derived(
		(investigation.error !== null && !anyRelayOk) ||
			(investigation.phase === 'done' && allRefused && investigation.skeletons.length === 0)
	);
	// The fill settled with REAL failures — spec §4: fallback + dismissible
	// banner, full OR partial degradation. Message stays numeric — never
	// "broken" — and the zero-interpreted text is keyed on the real fill
	// kind: an endpoint that answered but didn't conform is not
	// "unreachable" (spec §2 never-lie).
	// #106 lazy fill: `interpreted < total` ALONE is no longer a failure —
	// beyond-window cards were never asked, so the honest steady state of
	// an unscrolled result must NOT read as a fill failure. The banner fires
	// only when a lane actually lost something: amber ids (asked and
	// lost) or a pinned fill kind (an AIResult failure escaped the
	// retries). Never-asked raw cards show the neutral dashed face and no
	// banner (spec §2).
	// The settle verdict sentence is shared by the visible banner AND the
	// fillLive region (one derivation, so the two surfaces can't drift —
	// review finding on the a11y slice).
	const fillSettleNote = $derived(
		fillNote(
			investigation.fillStats.interpreted,
			investigation.fillStats.total,
			investigation.fillFailure,
			investigation.fillErrorMessage,
			investigation.rateLimitedCount
		)
	);
	const aiNote = $derived(
		investigation.result !== null &&
			!investigation.filling &&
			investigation.fillStats.total > 0 &&
			investigation.fillStats.interpreted < investigation.fillStats.total &&
			(investigation.failed.size > 0 || investigation.fillFailure !== null)
			? fillSettleNote
			: ''
	);
	// §4 translate-fallback is surfaced by the pipeline's capability notice
	// (which carries the failure class — timeout/unreachable/etc.) as the
	// banner; no second duplicate here.
	// §4: some relays dead → results from the rest + corner notice (a refused
	// leg is a degradation, not 'no matches'). Folded per relay before it
	// reaches the page (relay-readout.ts, issue #132): the pipeline emits one
	// slice per (search, relay) leg, so raw slices counted legs as relays.
	const relayReceipts = $derived(aggregatePerRelay(investigation.slices));
	const degradedRelays = $derived(relayReceipts.filter((r) => r.status !== 'ok'));
	const degradedNote = $derived(degradedBannerText(relayReceipts));
	// #83 (spec §2 never-lie): a restored session must read as fetched from
	// local storage, never as a fresh network replay; evicted ids got no
	// bytes at all and are counted honestly.
	const footerNotes = $derived(
		[
			...(investigation.restoredEvicted === null
				? []
				: investigation.restoredEvicted === 0
					? ['restored from local storage']
					: [
							'restored from local storage',
							`${investigation.restoredEvicted} evicted from local storage`
						]),
			...degradedRelays.map((r) => `relay ${r.url} ${r.status}`)
		]
	);
	// §4 honesty lane: every notice class surfaces as ONE roll-up banner —
	// verbatim per-notice facts live in the trace's ticks. Must be invoked
	// from a $derived so the $state read stays tracked.
	function noticeRollup(kind: PipelineNotice['kind'], plural: string): string {
		const items = investigation.notices.filter((n) => n.kind === kind);
		if (items.length === 0) return '';
		if (items.length === 1) return items[0].message;
		return `${items.length} ${plural} — details in the trace`;
	}
	const capabilityNote = $derived(
		noticeRollup('capability', 'relays report no or unverifiable search support')
	);
	const traversalNote = $derived(noticeRollup('traversal', 'context-fetch warnings'));
	// Issue #31 (spec §4): a cold-open share link carried relay hints and
	// some of them failed — the record still opened (from the rest of the
	// hints or the cache), so it's a degradation banner on both center
	// surfaces, not a block. Gated on hasShareHints (F2): a HINTLESS link
	// that resolved via the configured pool must not be blamed for "failed
	// hints" it never carried (spec §2 never-lie).
	const shareNote = $derived(
		!investigation.hasShareHints || investigation.shareHints.length === 0
			? ''
			: investigation.shareHints.length === 1
				? `hinted relay ${investigation.shareHints[0]} failed — record opened from the rest`
				: `${investigation.shareHints.length} hinted relays failed (${investigation.shareHints.join(' · ')}) — record opened from the rest`
	);
	// §4: no AI key set — everything still works; the hint belongs on the
	// RESULTS surface too (the hero's NoKeyBanner is invisible post-submit).
	const noKey = $derived(settings.apiKey === '' && investigation.result !== null);
	let dismissed = $state<Set<string>>(new Set());
	// Dismissals are per-run: a superseding/new investigation brings back the
	// warnings (review finding — page-level state outlived #36-keyed remounts).
	$effect(() => {
		void shell.session?.id;
		dismissed = new Set();
	});
	// Set-identity reassignment: $state tracks the reference (review finding —
	// the lambda was spelled three times).
	const dismiss = (key: string) => (dismissed = new Set([...dismissed, key]));

	/* #108 fill announcements — ONE polite live region on the results
	 * surface (pending cards carry aria-busy, but nothing SPOKE chunk
	 * progress to assistive tech). Chunk granularity = re-fire when
	 * fillStats.interpreted grows while this run's result is shown; the
	 * text changing under aria-live="polite" IS the announcement, no
	 * motion.
	 *
	 * #93 W1: the region also carries the SETTLE verdict — a completed
	 * fill says "All Y cards filled"; a settle that lost cards speaks the
	 * same deterministic sentence the visual banner renders (fillNote),
	 * so a sighted-only degradation now reaches assistive tech too. The
	 * sentence is gated exactly like the banner (real failure: a pinned
	 * fill kind or amber ids) so a merely never-asked lazy remainder
	 * announces neutral progress, never a failure it did not have
	 * (spec §2 never-lie). This is a dedicated div, NOT the
	 * svelte-announcer (route changes). */
	let lastFillAnnounced = 0;
	let finalFillAnnounced = false;
	let fillLive = $state('');
	$effect(() => {
		const filled = investigation.fillStats.interpreted;
		const total = investigation.fillStats.total;
		// The counters reset when a fresh fill starts (fillStats only grows
		// within a run) — the marks reset with them.
		if (filled < lastFillAnnounced) {
			lastFillAnnounced = 0;
			finalFillAnnounced = false;
		}
		if (investigation.result === null || total <= 0) return;
		if (investigation.filling) {
			if (filled > lastFillAnnounced) {
				lastFillAnnounced = filled;
				fillLive = `${filled} of ${total} cards filled`;
			}
			return;
		}
		// #106 cycle model: a lazy fill settles per arm, then re-arms on
		// scroll — a mid-run settle is not final. Only a complete fill may
		// latch (until the fillStats reset of a new run); an early partial
		// settle must not silence the later completion announcement.
		if (filled === total) {
			if (!finalFillAnnounced) {
				finalFillAnnounced = true;
				lastFillAnnounced = filled;
				fillLive = `All ${total} cards filled`;
			}
			return;
		}
		if (investigation.failed.size > 0 || investigation.fillFailure !== null) {
			fillLive = fillSettleNote;
			return;
		}
		// Settled with cards left raw and no real loss: a lazy never-asked
		// remainder speaks the neutral count it already spoke mid-fill
		// (spec §2 — never a failure the run didn't have).
		fillLive = `${filled} of ${total} cards filled`;
	});
</script>

<svelte:window onkeydown={onShellKeydown} />

<!-- inert while settings is open: keyboard focus stays inside the modal. -->
<div class="flex h-dvh w-full gap-3 p-3" inert={shell.settingsOpen ? true : undefined}>
	<!-- #93 W1 (WCAG 2.4.1): the shell's tab order walks the recents rail
		first, so this bypass is the shell's first focusable and jumps
		straight to <main id="main">. Hidden until keyboard-focused. -->
	<a href="#main" class="skip-link">Skip to content</a>
	<!-- #93 W1: the recents rail is a nav landmark; display:contents keeps
		the box tree identical so the flexible rail layout is untouched. -->
	<nav aria-label="Recent sessions" class="contents">
	<SidebarRecents
		collapsed={!shell.railOpen}
		sessions={shell.sessions}
		activeId={shell.session?.id ?? null}
		onToggle={() => shell.toggleRail()}
		onHome={() => shell.home()}
		onPick={(id) => {
			shell.openSession(id);
			// The current run is its session's LAST view (results or the
			// graph/card the user left open), not always Results. The run
			// record carries the same state across a reload.
			if (id === investigation.sessionId && (investigation.running || investigation.result !== null)) {
				landOnLastView();
				return;
			}
			// #83: a session evicted from memory by a reload rebuilds from local
			// storage and lands on its last view. Restores that decline (no run
			// row / fully evicted frontier) leave the honest placeholder.
			void investigation.restore(id).then((ok) => {
				// Identity guard (review H2): a start()/openShared() since the
				// click already own the rail — a late restore resolve must
				// never yank the view back.
				if (ok && shell.session?.id === id) landOnLastView();
			});
		}}
		onClose={(id) => {
		// spec §8: closing the active session aborts its run — the
		// orphan result must not land with no row to display it in.
		if (id === shell.session?.id) investigation.stop();
		shell.closeSession(id);
	}}
		onSettings={() => shell.toggleSettings()}
	/>
	</nav>

	<!-- #93 W1: the center column is the page's main landmark; the skip
		link targets this id. tabindex=-1 lets fragment navigation move
		focus here (browsers skip non-focusable targets), without adding
		main to the Tab order. -->
	<main
		id="main"
		tabindex="-1"
		bind:clientHeight={centerHeight}
		class="flex min-w-0 flex-1 flex-col overflow-hidden rounded-window bg-surface shadow-card"
	>
		<!-- In-app step stack (issue #142): one 44px bar for the results and
			session surfaces, hoisted above the surface switch so it persists
			across the hop (focus target stays mounted; no remount flicker).
			`trail` is null on the honest no-run placeholder (see above). -->
		{#if trail !== null}
			<BreadcrumbBar
				bind:this={breadcrumbBar}
				{trail}
				meta={shell.view === 'results' || truncated ? fetchedLine : ''}
				onCrumb={goToCrumb}
				onAscend={(target) => void ascend(target)}
			/>
		{/if}
		<div class="flex min-h-0 flex-1 flex-col {shell.view === 'results' ? '' : 'p-6'}">
			{#if shell.view === 'search'}
				<!-- J1 hero (issue #37) — the trace (#36) and results (#38)
				surfaces take over the center stage after submit. -->
				<div class="h-full w-full overflow-y-auto p-1">
					<SearchHero
						hasKey={settings.apiKey !== ''}
						onSearch={(q, title) => void investigation.start(q, title)}
						onSettings={() => shell.toggleSettings()}
					/>
				</div>
				{:else if shell.view === 'results'}
				<!-- The results surface (#38): rail + cards below the shared bar;
					§4 edge states replace the body. -->
				<!-- #108: the fill's one audible surface — visually hidden,
					polite, chunk-granular (logic above). Kept OUTSIDE the
					{#key} remount so announcements stay pure text diffs in a
					persistent region. -->
				<div aria-live="polite" class="sr-only">{fillLive}</div>
				{#key shell.session?.id}
					{#if relayDead}
						<!-- Receipts folded per relay (issue #132): ResultsError keys its
							list by url, so a per-leg list gave one dead host two entries
							with the same key (Svelte throws each_key_duplicate) and
							printed it twice. No cache row: a cache slice is always
							status 'ok', which is exactly what keeps relayDead false —
							this screen cannot mount on a cache-served run. -->
						<div class="flex min-h-0 w-full flex-1 flex-col items-center justify-center p-4">
							<ResultsError
								message={investigation.error ?? 'no relay answered the fetch'}
								relays={relayReceipts}
								onRetry={() => void investigation.start(investigation.lastQuestion)}
								onEditRelays={() => shell.toggleSettings()}
							/>
						</div>
					{:else}
						<div class="flex min-h-0 w-full flex-1">
							{#if railGroups.length > 0}
								<!-- facet rail: deterministic counts (spec §3, never AI);
									always on (owner decision, PR #42 — collapse pill removed) -->
								<div class="flex w-[216px] shrink-0 flex-col overflow-hidden border-r border-line">
									<FacetRail
										groups={railGroups}
										selections={investigation.selections}
										onToggle={(p, v) => investigation.toggleFacet(p, v)}
										onClearGroup={(p) => investigation.clearFacet(p)}
										onClearAll={() => investigation.clearFacets()}
									/>
								</div>
							{/if}
							<!-- the scroller must span the full area so its scrollbar sits
								at the outer edge (owner report 2026-09-11: scroll track
								overlaid the card column's border); banner/cohort lanes
								center themselves on the 760 rail individually -->
							<div class="flex min-h-0 min-w-0 flex-1 flex-col">
								<!-- §4 honesty lane: every banner one dismissal-keyed note; the
									no-key hint stays textual (Ctrl+, works) — these are notices,
									not buttons. Per-class roll-up (review finding): per-leg
									verbatim facts live in trace ticks; this lane states counts. -->
								{@render note(capabilityNote !== '', 'capability', capabilityNote)}
								{@render note(noKey, 'no-key', 'no key set — cards stay raw · set one in Settings (Ctrl+,)')}
								{@render note(aiNote !== '', 'ai-note', aiNote)}
								{@render note(degradedNote !== '', 'degraded', degradedNote)}
								{@render note(traversalNote !== '', 'traversal', traversalNote)}
								{@render note(shareNote !== '', 'share-hints', shareNote)}
								{#if investigation.result !== null}
									<!-- header: cohort only (spec §3); centers on the same 760
										rail as cards (scroller spans wider so its scrollbar
										lives at the area edge); breadcrumb owns fetched/truncation -->
									<div class="mx-auto flex w-full max-w-[760px] items-baseline gap-3 px-1 pb-1 pt-2">
										<span class="font-mono text-[12.5px] font-semibold text-ink">{cohort}</span>
									{#if outsideTrust > 0}
										<!-- spec §3/§9: the scope is stated once, and only when
											the trusted view actually hides observed records. -->
										<span class="font-mono text-[11px] text-ink-2">
											{outsideTrust} outside the trusted view ·
											<button
												type="button"
												class="text-accent-ink underline underline-offset-2 hover:text-ink"
												onclick={() => shell.toggleSettings()}
											>
												manage
											</button>
										</span>
									{/if}
										{#if anchorHidden}
											<!-- the results ring marks the CARD (graph anchor);
												a filtered-out anchor says so here, separately from
												the drawer's selected-event banner. -->
											<span class="font-mono text-[11px] text-ink-2">
												graph anchor hidden by filters ·
												<button
													type="button"
													class="text-accent-ink underline underline-offset-2 hover:text-ink"
													onclick={() => investigation.clearFacets()}
												>
													clear
												</button>
											</span>
										{/if}
										{#if selectionFiltered}
											<!-- the filtering surface owns its half of the
												announcement (ruling 11): a filtered-out
												selection is stated where it happened. -->
											<span class="font-mono text-[11px] text-ink-2">
												selected event hidden by filters ·
												<button
													type="button"
													class="text-accent-ink underline underline-offset-2 hover:text-ink"
													onclick={() => investigation.clearFacets()}
												>
													clear
												</button>
											</span>
										{/if}
										<span class="flex-1"></span>
										{#if graphEntry !== null && investigation.cards.length === 0}
											<!-- a metadata-only share/search has no product cards;
												the graph is still a real destination. The first
												admitted event becomes the anchor on demand. -->
											<button
												type="button"
												class="shrink-0 text-[12.5px] text-accent-ink underline underline-offset-2 hover:text-ink"
												onclick={openGraphFromResults}
											>
												View graph
											</button>
										{/if}
									</div>
								{/if}
								<!-- min-h-0/flex-1 + shrink-0 children: the scroller must own
									scrolling itself; h-full self-sized children clip the top.
									p-1: shadow-card's 1px ring is painted OUTSIDE the border
									box — flush children lose that ring to the overflow clip
									(owner report, issue #36). -->
								<div
									class="flex min-h-0 w-full flex-1 flex-col items-center gap-3 overflow-y-auto p-1 pb-3"
									bind:this={resultsScroller}
									onscroll={captureResultsScroll}
								>
									<div class="w-full max-w-[760px] shrink-0">
										<TaskTrace />
									</div>
									{#if stageWait}
										<!-- #91: translate, then fetch until the first admitted
											event paints the real skeleton cards. -->
										<div class="w-full max-w-[760px] shrink-0">
											<TranslateWait
												stage={investigation.phase === 'fetch' ? 'fetch' : 'translate'}
											/>
										</div>
									{/if}
									{#if emptyDone}
										<!-- spec §4: relays confirmed searchable, zero matched -->
										<ResultsEmpty
											filtered={Object.keys(investigation.selections).length > 0}
											{noTerms}
											trusted={outsideTrust > 0}
											outsideCount={outsideTrust}
											relayCount={investigation.runRelays.length}
											onManageTrust={() => shell.toggleSettings()}
											onClearFilters={() => investigation.clearFacets()}
											onAskDifferently={() => shell.home()}
										/>
									{:else}
										<!-- Card-gap (issue #118): while the settle traversal runs,
											the pre-context cohort can be EMPTY (an orphan-metadata-only
											text search assembles zero product cards) — keep the
											skeleton rail up instead of unmounting into a blank
											column. emptyDone gates the honest zero-verdict on
											running === false, so an empty list here can only be
											mid-settle. -->
										{#each railLive ? viewCards : investigation.skeletons as card (card.id)}
											<!-- data-card-id is the lazy-fill DOM contract
												(issue #106): the observer sweeps and arms by it.
												Cards only — skeletons carry no fill (no admitted
												subject yet, ruling 6). -->
											<div
												class="w-full max-w-[760px] shrink-0"
												data-card-id={railLive ? card.id : undefined}
												use:observeCard
											>
												<!-- skeletons stay inert (ruling 6 — no admitted
													subject behind them); settled cards open the
													dossier, the selected one wears the ring. -->
												<ResultCard
													{card}
													pending={investigation.pending.has(card.id)}
													failed={investigation.failed.has(card.id)}
													draft={railLive ? (investigation.drafts.get(card.id) ?? null) : null}
													selected={card.id === investigation.graphSubjectId}
													onOpen={railLive ? () => openDossier(card.id, 'results') : undefined}
												/>
											</div>
										{/each}
									{/if}
								</div>
								{#if footerNotes.length > 0}
									<!-- footer ledger (issue #38 S1): degraded legs +
										invalid-skipped count — breadcrumb bar owns
										fetched/truncation (BIBLE J2). Absent notes =
										absent strip (no empty hairline reserve). -->
									<div class="shrink-0 border-t border-line px-4 py-1.5">
										<span class="font-mono text-[10.5px] text-ink-3">{footerNotes.join(' · ')}</span>
									</div>
								{/if}
							</div>
						</div>
					{/if}
				{/key}
			{:else}
				<!-- Session surface (#29b): the subject-graph canvas + drawer, gated on
					session identity — a foreign live run's evidence never paints
					under this session's title. -->
				{#if sessionOwnsRun}
					<div class="flex min-h-0 w-full flex-1 flex-col">
						<!-- issue #31 (spec §4): the cold open lands on the SESSION
							surface, so the failed-hint degradation lives here too —
							same dismissible lane as the results surface. -->
						{@render note(shareNote !== '', 'share-hints', shareNote)}
						{#if outsideTrust > 0 && !sessionTrustedEmpty}
							<!-- Partial trust still states its scope above the graph.
							     The count is every hidden event (spec §3, same number
							     the results header reports), never a silent subset. -->
							<p class="shrink-0 px-1 pb-1 font-mono text-[11px] tabular-nums text-ink-2">
								{outsideTrust} outside the trusted view ·
								<button
									type="button"
									class="text-accent-ink underline underline-offset-2 hover:text-ink"
									onclick={() => shell.toggleSettings()}
								>
									manage
								</button>
							</p>
						{/if}
						{#if sessionTrustedEmpty}
							<!-- The session counterpart of ResultsEmpty: records are
							     observed, but none of the drawable ones is admitted.
							     Never a blank canvas and never a fabricated "no
							     evidence" (spec §2). -->
							<div
								data-session-trusted-empty
								class="m-auto flex max-w-72 flex-col items-center gap-3 text-center"
							>
								<p role="status" class="text-[13px] leading-relaxed text-ink-2">
									No products or linked records in this session are inside the trusted view.
								</p>
								<p class="font-mono text-[11.5px] tabular-nums text-ink-3">
									<span data-outside-count>{outsideTrustRecords}</span>
									{outsideTrustRecords === 1 ? ' record sits' : ' records sit'} outside the trusted view.
								</p>
								<button
									type="button"
									class="rounded-control border border-line px-3 py-1.5 text-[12.5px] text-ink-2 transition-colors duration-150 hover:bg-hover hover:text-ink"
									onclick={() => shell.toggleSettings()}
								>
									Manage trusted publishers
								</button>
							</div>
						{:else}
							{#key investigation.graphSubjectId}
								<GraphCanvas
									events={investigation.admittedEvents}
									cards={investigation.admittedCards}
									root={investigation.graphSubjectId}
									selectedEventId={investigation.selectedEventId}
									onSelect={selectNode}
									onDeselect={clearSelection}
								/>
							{/key}
						{/if}
					</div>
				{:else}
					{#if investigation.restoreMissId === shell.session?.id}
						<!-- #83 relic: the session's run record is missing or its whole
							frontier was evicted — only a re-run brings the data back. -->
						<div class="m-auto flex max-w-64 flex-col items-center gap-3 text-center">
							<p class="text-[12.5px] leading-relaxed text-ink-3">
								This session's evidence is gone from local storage. Re-run the search to bring it back.
							</p>
							{#if !shell.session?.title.startsWith('Shared ')}
								<button
									class="rounded-control border border-line px-3 py-1.5 text-[12.5px] text-ink-2 transition-colors duration-150 hover:bg-hover hover:text-ink"
									onclick={() => void investigation.start(shell.session?.title ?? '')}
								>
									Re-run this search
								</button>
							{:else}
								<!-- Cold-open share sessions (shareTitle, 'Shared ' prefix) carry
									no question — the title is a noun phrase; re-running it would
									search literal nonsense. -->
								<p class="text-[12.5px] leading-relaxed text-ink-3">
									Reopen it via the shared link instead.
								</p>
							{/if}
							<button
								type="button"
								class="text-[12.5px] text-accent-ink underline underline-offset-2 hover:text-ink"
								onclick={() => (shell.railOpen = true)}
							>
								Open sessions
							</button>
						</div>
					{:else}
						<div class="m-auto flex max-w-64 flex-col items-center gap-3 text-center">
							<p class="text-[12.5px] leading-relaxed text-ink-3">
								This session's evidence isn't in memory — older sessions aren't replayable
								yet. Run a new search to bring it back.
							</p>
							<button
								type="button"
								class="text-[12.5px] text-accent-ink underline underline-offset-2 hover:text-ink"
								onclick={() => (shell.railOpen = true)}
							>
								Open sessions
							</button>
						</div>
					{/if}
				{/if}
			{/if}
		</div>

		{#if shell.view === 'session' && sessionOwnsRun}
			<DetailDrawer
				open={shell.drawerOpen}
				height={Math.min(shell.drawerHeight, drawerMax)}
				maxHeight={drawerMax}
				{dossier}
				hiddenByFilter={selectionFiltered}
				selectionOutsideTrust={selectedOutsideTrust}
				onSelect={openDossier}
				onClearFilters={() => investigation.clearFacets()}
				onClearSelection={clearSelection}
				onToggle={() => {
					shell.toggleDrawer();
					rememberCurrentView();
				}}
				onResize={(next) => (shell.drawerHeight = next)}
			/>
		{/if}
	</main>

	{#if shell.view === 'session'}
		<ChatColumn
			collapsed={!shell.chatOpen}
			onToggle={() => shell.toggleChat()}
			unread={chat.unseen}
			grounded={chatGrounded}
			trustedViewEmpty={sessionTrustedEmpty}
			onSend={askChat}
			onOpenDossier={openDossier}
		/>
	{/if}
</div>

{#if shell.settingsOpen}
	<SettingsDialog
		onClose={() => {
			shell.toggleSettings();
			// #84: key edits COMMIT at dialog close (the field writes per
			// keystroke — firing there would spend a doomed fill on a partial
			// key). Guards inside keyArrived own every non-fill case.
			void investigation.keyArrived();
		}}
	/>
{/if}

{#snippet note(show: boolean, key: string, message: string)}
	{#if show && !dismissed.has(key)}
		<!-- §4 honesty lane — centers on the card rail; the scroller stays
			edge-to-edge so its scrollbar lives at the area edge -->
		<div class="mx-auto w-full max-w-[760px] px-1 pt-1">
			<NoticeBanner {message} onDismiss={() => dismiss(key)} />
		</div>
	{/if}
{/snippet}
