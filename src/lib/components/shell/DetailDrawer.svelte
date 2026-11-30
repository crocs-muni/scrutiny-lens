<script lang="ts">
	/* DETAIL DRAWER — bottom drawer below the canvas (spec §9 + issue #10):
	 * sticky counted sections (Summary · Content · History · Files), a
	 * resizable splitter, a 32px collapsed handle. The drawer stays MOUNTED
	 * when collapsed — the section body is clipped, not destroyed — so the
	 * citation ring (spec §9, chat step) persists across open/closed.
	 *
	 * Subjects (issue #29a): all four sections render the Dossier derivation
	 * ($lib/dossier.ts) — deterministic by construction (spec §2 rule 1),
	 * resolve() the only patch source. Design rulings #29 comment
	 * 2026-09-13: frozen content carries a deterministic state banner;
	 * History = canonical chain + retraction row + a non-canonical group;
	 * Files rows speak N1⑦'s arrow language; the active section persists
	 * across dossier swaps (chrome class, same as height); a retracted
	 * subject renders fully — Show deleted never gates an opened dossier. */

	import {
		IconChevronDown,
		IconChevronUp,
		IconClock,
		IconCpu,
		IconShield,
		IconX
	} from '@tabler/icons-svelte';
	import { nip19 } from 'nostr-tools';
	import KeyHint from './KeyHint.svelte';
	import SharePopover from './SharePopover.svelte';
	import PublisherChip from '../ui/PublisherChip.svelte';
	import { firstPaintBloom } from '../ui/bloom.svelte';
	import { COLLAPSE } from '../ui/motion';
	import { formatRel, shell, type DrawerSection } from '$lib/shell.svelte';
	import { VERB_CLIP, incomingFrom, type Dossier, type HistoryRow } from '$lib/dossier';
	import { artifactIcon, artifactName, formatBytes } from '$lib/artifacts';
	import { IconArrowUpRight } from '@tabler/icons-svelte';
	import { clipMiddle } from '$lib/text';
	import { recordTypeTerm } from '$lib/terms';

	interface Section {
		key: DrawerSection;
		label: string;
	}

	/* Title-settle (issue #82): the drawer's two-face title (mono rule-5 ⇄
	 * sans interpreted) flips when the card merge lands while the drawer is
	 * open — one ~200ms settle-flip marks the change. The baseline is
	 * SUBJECT-keyed because the drawer swaps dossiers in place (record
	 * deep-links); without it subject B's first view would bloom off
	 * subject A's baseline — motion asserting provenance instead of
	 * change. Contract lives in firstPaintBloom. */
	const bloom = firstPaintBloom(
		() => dossier !== null && dossier.title.interpreted,
		() => dossier?.subject.id ?? null,
	);

	interface Props {
		open: boolean;
		/** Open height in px. */
		height: number;
		/** Drag clamp upper bound, measured by the parent canvas card. */
		maxHeight: number;
		/** The selected subject's dossier — null renders the honest
		 * no-subject line (ruling 7), never placeholder copy. */
		dossier: Dossier | null;
		/** ADR 0001 companion: the subject survives filtering, but the
		 * drawer says so — persistence is never silent. */
		hiddenByFilter?: boolean;
		/** Files rows deep-link (BIBLE 678): selecting a counterparty swaps
		 * the dossier in place — the metadata-dossier path pre-canvas. */
		onSelect?: (id: string) => void;
		onClearFilters?: () => void;
		/** Visible twin of the Esc first step: clear the drawer subject while
		 * the graph anchor stays (#29b ruling 7, issue #142 review). */
		onClearSelection?: () => void;
		/** The selection is observed by this session but the trusted view
		 * hides it: the dossier still renders and the drawer names admission
		 * as the reason (CONTEXT — never silent, never a null dossier for a
		 * restored Selection). */
		selectionOutsideTrust?: boolean;
		onToggle: () => void;
		onResize: (next: number) => void;
	}

	let {
		open,
		height,
		maxHeight,
		dossier,
		hiddenByFilter = false,
		onSelect,
		onClearFilters,
		onClearSelection,
		selectionOutsideTrust = false,
		onToggle,
		onResize
	}: Props = $props();

	// spec §9: 32px collapsed handle.
	const COLLAPSED = 32;
	/** One clamp for both input paths — pointer drag and keyboard steps land
	 * on identical bounds, so MIN_OPEN is the shared floor (APG window
	 * splitter, #93 W1). */
	const MIN_OPEN = 168;
	/** Keyboard resize granularity (#93 W1): 16px per arrow press — fine
	 * enough to be precise, coarse enough to be usable without a pointer. */
	const STEP = 16;

	const SECTIONS: Section[] = [
		{ key: 'summary', label: 'Summary' },
		{ key: 'content', label: 'Content' },
		{ key: 'history', label: 'History' },
		{ key: 'files', label: 'Files' }
	];

	// Counts live on the dossier (§2 rule 2: each equals its rows rendered);
	// Content has no meaningful count, so its chip stays hidden.
	const counts = $derived<Partial<Record<DrawerSection, number>>>(
		dossier === null ? {} : { ...dossier.counts, content: undefined }
	);

	// The active section is user-owned chrome (ruling 9): dossier swaps keep
	// it — comparison flows read History-at-A then History-at-B. It lives on
	// the shell because this component unmounts on every view hop.
	const active = $derived(shell.drawerSection);
	let dragging = $state(false);

	/** Clamp + commit: the single height-write both input paths funnel
	 * through, so pointer drag and keyboard steps can never diverge. */
	function applyHeight(next: number) {
		onResize(Math.round(Math.min(Math.max(next, MIN_OPEN), maxHeight)));
	}

	function startDrag(event: PointerEvent) {
		event.preventDefault();
		const startY = event.clientY;
		const startHeight = height;
		dragging = true;
		const move = (e: PointerEvent) => applyHeight(startHeight + (startY - e.clientY));
		const up = () => {
			dragging = false;
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
	}

	/** APG window-splitter keys (#93 W1): ArrowUp grows the drawer,
	 * ArrowDown shrinks it (matching the drag direction), Home/End jump to
	 * the clamp bounds. */
	const SPLITTER_KEYS: Record<string, (h: number, max: number) => number> = {
		ArrowUp: (h) => h + STEP,
		ArrowDown: (h) => h - STEP,
		Home: () => MIN_OPEN,
		End: (_, max) => max
	};

	function onSplitterKey(event: KeyboardEvent) {
		const next = SPLITTER_KEYS[event.key]?.(height, maxHeight);
		if (next === undefined) return;
		event.preventDefault();
		applyHeight(next);
	}

	/** Machine-readable form for <time datetime>. */
	function isoOf(createdAt: number): string {
		return new Date(createdAt * 1000).toISOString();
	}

	/** BIBLE's hover convention: relative clock, absolute time in the tooltip. */
	function absolute(createdAt: number): string {
		const iso = isoOf(createdAt);
		return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
	}

	/** History rows name authors as short npubs (mono) — kind-0 profiles
	 * belong to the publisher chip, not per-row fetches. The tooltip carries
	 * the same encoding in full, so the two can be matched. */
	function shortNpub(npub: string): string {
		return `${npub.slice(0, 14)}…`;
	}

	/** State word per row (mono vocabulary, all computed). */
	function rowState(row: HistoryRow): string {
		switch (row.state) {
			case 'root':
				return 'root';
			case 'applied':
				return 'applied';
			case 'halted-here':
				return 'halted here';
			case 'fork-parent':
				return 'shared parent';
			case 'fork-branch':
				return 'fork branch';
			case 'pending':
				return 'pending';
			case 'overlay':
				return row.overlayState ?? 'overlay';
			case 'retraction':
				return 'retracted';
		}
	}

	/** The only-patchless-chain case: one honest root row (startup mandate) —
	 * true when no canonical patch, non-canonical entry, or retraction exists. */
	const bareRoot = $derived(
		dossier !== null && dossier.history.every((r) => r.state === 'root')
	);
</script>
<section
	aria-label="Detail drawer"
	data-drawer-collapsed={!open}
	class="relative flex shrink-0 flex-col overflow-hidden border-t border-line"
	style:height="{open ? height : COLLAPSED}px"
	style:transition={dragging ? 'none' : `height ${COLLAPSE.duration}ms ${COLLAPSE.easing}`}
	style:--drawer-copy-duration="{COLLAPSE.copyDuration}ms"
>
	{#if open}
		<!-- splitter: drag between canvas and dossier. svelte-check flags the
		 * focusable role=separator as noninteractive — false positive, the
		 * shape is WAI-ARIA canon. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
		<div
			role="separator"
			tabindex="0"
			aria-orientation="horizontal"
			aria-label="Resize detail drawer"
			aria-controls="drawer-region"
			aria-valuenow={height}
			aria-valuemin={MIN_OPEN}
			aria-valuemax={maxHeight}
			onpointerdown={startDrag}
			onkeydown={onSplitterKey}
			class="group flex h-2.5 w-full shrink-0 cursor-row-resize touch-none items-center justify-center"
		>
			<span
				class="h-1 w-9 rounded-full bg-line transition-colors duration-150 group-hover:bg-line-strong"
			></span>
		</div>
	{/if}

	<!-- counted section bar sticks to the drawer's top (= the 32px collapsed handle) -->
	<div class="flex h-8 shrink-0 items-center gap-0.5 px-2">
		{#each SECTIONS as section (section.key)}
			<button
				type="button"
				aria-pressed={active === section.key}
				onclick={() => (shell.drawerSection = section.key)}
				class="flex h-6 items-center gap-1 rounded-chip px-2 text-[12.5px] font-medium transition-colors duration-100 {active ===
				section.key
					? 'bg-accent-tint text-accent-ink'
					: 'text-ink-2 hover:bg-hover'}"
			>
				{section.label}
				{#if counts[section.key] !== undefined}
					<span class="font-mono text-[11px] text-ink-3">· {counts[section.key]}</span>
				{/if}
			</button>
		{/each}
		<!-- The collapsed handle names the subject (ruling 2 — selection is
			marked on this surface too); mono when uninterpreted, matching the
			fallback vocabulary everywhere else. -->
		{#if !open && dossier !== null}
			<span
				class="ml-2 min-w-0 truncate {dossier.title.interpreted
					? 'text-[12px] font-medium text-ink'
					: 'font-mono text-[11px] text-ink-2'} {bloom.active ? 'settle-flip' : ''}"
				onanimationend={() => bloom.clear()}
			>
				{dossier.title.text}
			</span>
		{/if}
		<span class="min-w-0 flex-1"></span>
		<!-- BIBLE L1090: share lives in the drawer header — copies the
			record's share links (issue #31: URL + nostr: URI). -->
		{#if dossier !== null}
			<KeyHint
				label="Clear selection"
				side="top"
				class="primitive-icon-button shrink-0 text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink"
				onclick={() => onClearSelection?.()}
			>
				<IconX size={14} stroke-width={2} />
			</KeyHint>
			<SharePopover subject={dossier.subject} />
		{/if}
		<KeyHint
			label="Detail drawer"
			keys="Ctrl+;"
			side="top"
			aria-expanded={open}
			class="primitive-icon-button shrink-0 text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink"
			onclick={onToggle}
		>
			{#if open}
				<IconChevronDown size={16} stroke-width={2} />
			{:else}
				<IconChevronUp size={16} stroke-width={2} />
			{/if}
		</KeyHint>
	</div>

	<!-- Body stays mounted while collapsed (citation-ring persistence, header
	 * comment); the frame clips it and the copy fades ahead of the height. -->
	<div id="drawer-region" class="drawer-copy min-h-0 flex-1 overflow-y-auto px-3 pt-1 pb-3">
		{#if hiddenByFilter}
			<!-- ADR 0001: the subject outlives the filter, and says so. -->
			<div
				class="mb-2 flex items-center gap-2 rounded-[8px] border border-line bg-inset px-2.5 py-1.5 font-mono text-[11px] text-ink-2"
			>
				hidden by the current filter
				{#if onClearFilters !== undefined}
					<button
						type="button"
						class="text-accent-ink underline underline-offset-2 hover:text-ink"
						onclick={() => onClearFilters()}
					>
						clear filters
					</button>
				{/if}
			</div>
		{/if}

		{#if selectionOutsideTrust}
			<!-- CONTEXT: a restored Selection still renders its dossier, with
			     the reason named. The strip names admission; the body below
			     stays the full dossier. -->
			<div
				data-selection-outside-trust
				role="status"
				class="mb-2 flex items-center gap-2 rounded-[8px] border border-line bg-inset px-2.5 py-1.5 font-mono text-[11px] text-ink-2"
			>
				outside the trusted view
			</div>
		{/if}

		{#if dossier === null}
			<!-- ruling 7: one honest line, section bar above stays constant. -->
			<p class="max-w-md font-mono text-[11.5px] leading-relaxed text-ink-3">
				select a result to open its dossier
			</p>
		{:else if active === 'summary'}
			<div class="flex items-center gap-2.5">
				<!-- ① kind-mapped neutral icon tile (BIBLE N1/N2); the record type
					exists only here, so the tile is a named, focusable image and its
					tooltip names the vocabulary: spec §0 — every record is an event. -->
				<KeyHint nameless side="bottom" label={recordTypeTerm(dossier.subjectType)}>
					{#snippet trigger({ props })}
						<span
							{...props}
							role="img"
							aria-label="{dossier.subjectType} record"
							class="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] border border-line bg-inset {dossier.subjectType ===
							'product'
								? 'text-accent-ink'
								: 'text-ink-2'}"
						>
							{#if dossier.subjectType === 'product'}
								<IconCpu size={16} stroke={1.7} aria-hidden="true" />
							{:else}
								<IconShield size={16} stroke={1.7} aria-hidden="true" />
							{/if}
						</span>
					{/snippet}
				</KeyHint>
				<!-- ② title: sans on a cache hit, mono rule-5 on a miss — the
					exact same two faces the card has (§2 rule 5). -->
				<span
					class="min-w-0 truncate {dossier.title.interpreted
						? 'text-[14px] font-semibold text-ink'
						: 'font-mono text-[12px] font-medium text-ink-2'} {bloom.active ? 'settle-flip' : ''}"
					onanimationend={() => bloom.clear()}
				>
					{dossier.title.text}
				</span>
				{#if dossier.retracted}
					<!-- protocol kind-5, never presentational (spec §2 rule 2);
						the drawer's pill matches the card's exactly (ruling 3). -->
					<span
						class="shrink-0 rounded-full border border-[oklch(0.93_0.04_20)] bg-red-tint px-2.5 py-0.5 font-mono text-[11px] font-medium text-red"
					>
						retracted
					</span>
				{/if}
				<span class="flex-1"></span>
				<!-- ③ publisher (kind-0 dot+name, npub fallback) · ⑤ time -->
				<PublisherChip pubkey={dossier.publisher} focusable />
				<KeyHint nameless side="bottom">
					{#snippet content()}
						<span class="font-mono">{absolute(dossier.createdAt)}</span>
					{/snippet}
					{#snippet trigger({ props })}
						<time
							{...props}
							datetime={isoOf(dossier.createdAt)}
							class="inline-flex shrink-0 items-center gap-1.5 text-ink-2"
						>
							<IconClock size={12} stroke={2} aria-hidden="true" />
							<span class="font-mono text-[11px]">{formatRel(dossier.createdAt * 1000)}</span>
						</time>
					{/snippet}
				</KeyHint>
			</div>
			<!-- ④ description: one line on both kinds — a product's card snippet or
			 * a record's node-tile label; an uninterpreted subject renders no line
			 * at all rather than fabricated prose. -->
			{#if dossier.admittedVia !== null}
				<!-- ADR 0004: the curated list is the default admission view, and a
				 * record the list does not hold can still enter through a trusted
				 * publisher's binding. Neutral inset, same as the filter strip —
				 * provenance, not a warning: no new hue, no pill. -->
				<div
					data-admitted-via
					class="mt-2 flex flex-wrap items-center gap-1.5 rounded-[8px] border border-line bg-inset px-2.5 py-1.5 font-mono text-[11px] text-ink-2"
				>
					Reached through <PublisherChip pubkey={dossier.admittedVia.publisherPubkey} />'s binding
					to
					<span class="min-w-0 truncate text-ink">{dossier.admittedVia.otherTitle}</span>.
				</div>
			{/if}
			{#if dossier.snippet !== undefined}
				<p class="mt-1.5 text-[13.5px] leading-relaxed text-ink-2">{dossier.snippet}</p>
			{/if}
			{#if dossier.identifiers.length > 0}
				<div class="mt-2 flex flex-wrap items-center gap-1.5">
					{#each dossier.identifiers as id (id)}
						<span
							class="rounded-[6px] border border-line bg-inset px-2 py-[3px] font-mono text-[11px] text-ink-2"
						>
							{id}
						</span>
					{/each}
				</div>
			{/if}
		{:else if active === 'content'}
			<!-- Content = resolve()'s chain content verbatim, monospace; frozen
				content carries its deterministic state banner (ruling 4). -->
			{#if dossier.content.banner !== null}
				<p
					class="mb-2 rounded-[6px] border border-line bg-inset px-2.5 py-1.5 font-mono text-[11px] text-ink-2"
				>
					{dossier.content.banner}
				</p>
			{/if}
			{#if dossier.content.text !== null}
				<pre
					class="font-mono text-[11.5px] leading-relaxed break-all whitespace-pre-wrap text-ink">{dossier
						.content.text}</pre>
			{:else if dossier.content.banner === null}
				<p class="font-mono text-[11.5px] text-ink-3">no content</p>
			{/if}
		{:else if active === 'history'}
			<div class="flex flex-col gap-1">
				{#each dossier.history as row, i (row.id + row.state)}
					{#if i > 0 && !row.canonical && dossier.history[i - 1].canonical}
						<!-- ruling 5: overlays and pending render as their own
							group — never silently mixed into the chain. -->
						<div
							class="mt-2 mb-1 border-t border-line pt-1.5 font-mono text-[10.5px] tracking-wide text-ink-3 uppercase"
						>
							not in the canonical chain
						</div>
					{/if}
					<div class="flex items-center gap-2 text-[12px] text-ink-2" data-history-row>
						<span class="w-7 shrink-0 font-mono text-[11px] text-ink-3">
							{row.position !== null ? `#${row.position}` : '·'}
						</span>
						{#if !row.observed}
							<!-- #165: the reference is real, its event is not in the
								admitted set — say that, never a blank author or 1970. A
								dashed chip marks the absence (nothing is claimed). -->
							<span
								class="shrink-0 rounded-[6px] border border-dashed border-line bg-inset px-2 py-px font-mono text-[10.5px] text-ink-2"
							>
								referenced, not fetched
							</span>
						{:else if row.state === 'retraction'}
							<span
								class="shrink-0 rounded-full border border-[oklch(0.93_0.04_20)] bg-red-tint px-2 py-px font-mono text-[10.5px] font-medium text-red"
							>
								retracted
							</span>
						{:else}
							<span
								class="shrink-0 rounded-[6px] border border-line bg-inset px-2 py-px font-mono text-[10.5px] text-ink-2 {row.state ===
									'overlay' && row.overlayState !== 'clean'
									? 'border-orange/40 text-orange'
									: ''}"
							>
								{rowState(row)}
							</span>
						{/if}
						{#if bareRoot}
							<span class="font-mono text-[11px] text-ink-3">no patches observed</span>
						{/if}
						<span class="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-3">
							{row.id.slice(0, 16)}…
						</span>
						<!-- Row values are hover-only (no per-row tab stops on a long
							history): the full npub rides as sr-only text and the time as
							a time element with its datetime. Both read the row's admitted
							event, so an unobserved row renders neither (#165). -->
						{#if row.observed}
							{@const npub = nip19.npubEncode(row.event.pubkey)}
							<KeyHint hoverOnly nameless side="top">
								{#snippet content()}
									<span class="font-mono break-all">{npub}</span>
								{/snippet}
								{#snippet trigger({ props })}
									<span {...props} class="shrink-0 font-mono text-[11px] text-ink-3">
										<span aria-hidden="true">{shortNpub(npub)}</span>
										<span class="sr-only">{npub}</span>
									</span>
								{/snippet}
							</KeyHint>
							<KeyHint hoverOnly nameless side="top">
								{#snippet content()}
									<span class="font-mono">{absolute(row.event.created_at)}</span>
								{/snippet}
								{#snippet trigger({ props })}
									<time
										{...props}
										datetime={isoOf(row.event.created_at)}
										class="shrink-0 font-mono text-[11px] text-ink-2"
									>
										{formatRel(row.event.created_at * 1000)}
									</time>
								{/snippet}
							</KeyHint>
						{/if}
					</div>
				{/each}
			</div>
		{:else}
			<!-- Files: the record's ARTIFACTS (#77) — one row per imeta
				descriptor (imeta ONLY, ruling 2026-09-17; content URLs are
				never files, artifacts.ts); subject-own rows first ("this
				record"), then per (binding × record) with verb chip and
				counterparty/story deep-link preserved (BIBLE-678). The file
				row itself is the external anchor (noopener,noreferrer); the
				record chip swaps the dossier in place. -->
			{#if dossier.files.length === 0}
				<p class="font-mono text-[11.5px] text-ink-3">no artifacts in this record or its bound references</p>
			{:else}
				<div class="flex flex-col gap-1">
					{#each dossier.files as row (row.id)}
						{@const RowIcon = artifactIcon(row.artifact)}
						<div
							class="group/row rounded-[8px] px-1.5 py-1.5 transition-colors duration-100 hover:bg-hover"
						>
							<!-- Discoverability ruler (design review 2026-09-17): a 32px
								bordered ICON TILE + a real bordered OPEN chip — both button
								vocabulary at rest, never hover-revealed affordances. The
								13px trailing icon whispered and was missed (owner). -->
							<div class="flex items-center gap-2.5">
								<div
									class="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] border border-line bg-surface text-ink-2 shadow-[var(--shadow-hairline)]"
								>
									<RowIcon size={17} stroke={1.7} />
								</div>
								<!-- Name+url block is one anchor: alt, else the URL's own
									basename — never a hash (human name beats machine id). -->
								<!-- Full hash lives on the name tooltip (design review: the
									10px pill was the loudest non-action element in the row and
									decides nothing) -->
								<KeyHint nameless side="top">
									{#snippet content()}
										<span class="block {row.artifact.label !== undefined ? '' : 'font-mono break-all'}"
											>{artifactName(row.artifact)}</span
										>
										<span class="mt-1 block font-mono break-all">{row.artifact.url}</span>
										{#if row.artifact.sha256 !== undefined}
											<span class="mt-1 block font-mono break-all">SHA-256 {row.artifact.sha256}</span>
										{/if}
									{/snippet}
									{#snippet trigger({ props })}
										<a
											{...props}
											href={row.artifact.url}
											target="_blank"
											rel="noopener noreferrer"
											class="block min-w-0 flex-1 rounded-[6px] outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent"
										>
											<div class="truncate text-[13px] font-medium text-ink group-hover/row:text-accent-ink">
												{artifactName(row.artifact)}
											</div>
											<div class="truncate font-mono text-[10.5px] text-ink-3">
												{clipMiddle(row.artifact.url, 72)}
											</div>
										</a>
									{/snippet}
								</KeyHint>
								<!-- Size is decision context for a download — honest
									placeholder when the descriptor never stated one. -->
								<span
									class="shrink-0 self-center font-mono tabular-nums text-[11px] {row.artifact.sizeBytes === undefined
										? 'italic text-ink-3'
										: 'text-ink-2'}"
								>
									{row.artifact.sizeBytes !== undefined ? formatBytes(row.artifact.sizeBytes) : 'size unknown'}
								</span>
								<KeyHint nameless side="top" label="Open {artifactName(row.artifact)} in a new tab">
									{#snippet trigger({ props })}
										<a
											{...props}
											href={row.artifact.url}
											target="_blank"
											rel="noopener noreferrer"
											aria-label="Open {artifactName(row.artifact)}"
											class="flex h-[30px] shrink-0 items-center gap-1.5 rounded-[8px] border border-line-strong bg-surface px-2.5 text-[12px] font-medium text-ink shadow-[var(--shadow-btn)] transition-colors duration-100 hover:bg-ink hover:text-surface outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent active:scale-[0.99]"
										>
											<IconArrowUpRight size={14} stroke={2} />
											<span>Open</span>
										</a>
									{/snippet}
								</KeyHint>
							</div>
							<!-- "Endpoint" is protocol jargon: the tooltip says what the click
								opens, then the full id; the full verb joins it only when the
								chip clipped it. -->
							<KeyHint nameless side="top" onclick={() => onSelect?.(row.recordId)}>
								{#snippet content()}
									<span class="block"
										>{row.destination === 'subject' ? 'Open root record' : 'Open linked record'}</span
									>
									<span class="mt-1 block font-mono break-all">{row.recordId}</span>
									{#if row.verb !== null && clipMiddle(row.verb, VERB_CLIP) !== row.verb}
										<span class="mt-1 block font-mono break-all">{row.verb}</span>
									{/if}
								{/snippet}
								{#snippet trigger({ props })}
									<button
										type="button"
										{...props}
										class="mt-0.5 flex min-w-0 items-center gap-1.5 text-left"
									>
										<span class="shrink-0 font-mono text-[10.5px] text-ink-3">
											{row.destination === 'subject' && row.verb !== null ? '←' : row.verb !== null ? '→' : '·'}
										</span>
										{#if row.verb !== null && row.verb !== ''}
											<!-- corpus bindings carry machine sentences, not
												four-letter verbs — the chip clips (full text on
												hover + in Content); the count is untouched. -->
											<span
												class="shrink-0 rounded-[6px] border border-line bg-inset px-1.5 py-px font-mono text-[10px] text-ink-2"
											>
												{clipMiddle(row.verb, VERB_CLIP)}
											</span>
										{/if}
										{#if row.recordTitle !== null}
											{@const provenance = incomingFrom(row.recordTitle)}
											<span
												class="truncate {provenance.interpreted
													? 'text-[12px] font-medium text-ink'
													: 'font-mono text-[11px] text-ink-2'}"
											>
												{provenance.text}
											</span>
										{:else}
											<span class="shrink-0 font-mono text-[10.5px] text-ink-3">this record</span>
										{/if}
									</button>
								{/snippet}
							</KeyHint>
						</div>
					{/each}
				</div>
			{/if}
		{/if}
	</div>
</section>

<style>
	.drawer-copy {
		opacity: 1;
		transition: opacity var(--drawer-copy-duration) ease-out;
	}
	/* Height collapse: copy exits first, frame follows — same harness
	 * choreography as the column collapses (issue #10). */
	[data-drawer-collapsed='true'] .drawer-copy {
		opacity: 0;
	}
	/* Note: the title's settle mark is the shared `.settle-flip` class in
	 * app.css (issue #82) — one motion vocabulary, no local copies. */
</style>
