<script lang="ts">
	/* SETTINGS DIALOG (issue #11, spec §5/§6/§8): AI provider (endpoint / key /
	 * live model list), appearance, relay pool editor (1–4 entries), the
	 * device-local trusted-publisher list (spec §2, ADR 0004), and the one
	 * Clear-all action. Replaces the #10 staging overlay; mounted only
	 * while open (+page.svelte gates on shell.settingsOpen), so drafts copy
	 * from the hydrated settings singleton at mount.
	 *
	 * The key is this tab's session only (spec §6): setApiKey keeps it in runes
	 * state and session storage and arms the registerSecret strip; nothing
	 * here serializes it into the database. */

	import { Combobox } from 'bits-ui';
	import { untrack } from 'svelte';
	import {
		IconCheck,
		IconChevronDown,
		IconDeviceDesktop,
		IconMoon,
		IconPlus,
		IconSun,
		IconTrash,
		IconX
	} from '@tabler/icons-svelte';
	import { fetchModels } from '$lib/ai/models';
	import { persistNote } from '$lib/components/shell/persist-note';
	import KeyField from '$lib/components/ui/KeyField.svelte';
	import KeyHint from './KeyHint.svelte';
	import { clearAllLocalData } from '$lib/db';
	import {
		clearSessionKey,
		nextAutoModel,
		rebaseRelayDrafts,
		sameRelayPool,
		settings
	} from '$lib/settings.svelte';
	import { RELAY_MAX, RELAY_MIN, type Appearance } from '$lib/config';
	import { publisherNpub } from '$lib/publisher';
	import { getProfile } from '$lib/net/profiles';
	import { trust } from '$lib/trust-store.svelte';

	interface Props {
		onClose: () => void;
	}

	let { onClose }: Props = $props();

	// ── AI provider ──────────────────────────────────────────────────────────

	let endpointDraft = $state(settings.endpoint);
	/** True while the endpoint field carries typed-but-uncommitted text:
		* the rebase $effect below must hold the draft then, not follow the
		* committed endpoint. */
	let endpointDirty = $state(false);
	// Pristine endpoint drafts follow the committed endpoint — the same guard
	// the relay drafts carry. The dialog can mount before settings.ready()
	// resolves and would show DEFAULT_ENDPOINT while the hydrated one lands
	// underneath; an innocent blur would then persist the default over the
	// user's real endpoint (exactly the class the relay drafts were fixed
	// for). Dirty drafts are the fresher truth and stay put.
	$effect(() => {
		if (endpointDirty) return;
		endpointDraft = settings.endpoint;
	});
	// Focus management for the hand-rolled modal: land in the first field on
	// open (the background is inert, +page.svelte),
	// put focus back where it came from on unmount.
	let endpointEl: HTMLInputElement | null = $state(null);
	let returnFocusTo: Element | null = null;
	$effect(() => {
		if (returnFocusTo === null) returnFocusTo = document.activeElement;
		endpointEl?.focus();
		return () => {
			// The unmount races the shell's [inert] lift (+page.svelte):
			// in Chromium a focus() onto an element whose ancestor still
			// carries inert silently fails, leaving focus on <body> (WCAG
			// 2.4.3, APG dialog-modal's "focus returns to the invoker").
			// Svelte flushes the whole reactive batch — including the inert
			// attribute removal — in the same microtask this cleanup runs
			// in, so ONE deferral sees the final DOM. A retry loop here
			// would freeze the tab if inert never lifts (the rail can stay
			// inert-gated). bits-ui's FocusScope has the same race, so this
			// stays hand-rolled on purpose.
			const to = returnFocusTo as HTMLElement | null;
			if (to === null || to.isConnected === false) return;
			queueMicrotask(() => to.focus?.());
		};
	});

	function commitEndpoint(): void {
		const endpoint = endpointDraft.trim();
		// Blank is "not entered yet", never a payload (same rule as the relay
		// rows) — the draft stays as typed rather than being committed.
		if (endpoint === '') return;
		// Pristine again: setEndpoint writes settings.endpoint synchronously,
		// so the rebase effect settles the draft on the committed value.
		endpointDirty = false;
		if (endpoint !== settings.endpoint) void settings.setEndpoint(endpoint);
	}

	/** Live model list (spec §5): refetches (debounced) whenever the endpoint
	 * or key changes. No key → the combobox shows a hint instead. */
	type ModelState = 'idle' | 'loading' | 'ready' | 'error';
	let modelState = $state<ModelState>('idle');
	let models = $state<string[]>([]);
	let modelError = $state('');
	let modelInput = $state(settings.model);
	// Value last auto-selected by the single-model rule (spec §5); a user pick clears it.
	let autoSelected = $state<string | null>(null);

	const filteredModels = $derived(
		models
			.filter((m) => m.toLowerCase().includes(modelInput.toLowerCase()))
			.map((m) => ({ value: m, label: m }))
	);

	$effect(() => {
		const endpoint = settings.endpoint;
		const apiKey = settings.apiKey;
		if (apiKey === '') {
			modelState = 'idle';
			models = [];
			return;
		}
		const controller = new AbortController();
		modelState = 'loading';
		const timer = setTimeout(() => {
			void (async () => {
				try {
					const result = await fetchModels(endpoint, apiKey, controller.signal);
					if (controller.signal.aborted) return;
					if (result.ok) {
						models = result.models;
						modelState = 'ready';
						const fill = nextAutoModel(result.models, settings.model, autoSelected);
						if (fill !== null) {
							autoSelected = fill;
							void settings.setModel(fill);
							modelInput = fill;
						}
					} else {
						models = [];
						modelError =
							result.kind === 'http'
								? `Endpoint answered ${result.status}.`
								: result.kind === 'invalid'
									? 'Endpoint did not return an OpenAI-style model list.'
									: 'Endpoint unreachable.';
						modelState = 'error';
					}
				} catch {
					// Aborted by a newer effect run.
				}
			})();
		}, 400);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	});

	// ── Appearance (spec §5: light / dark / system) ──────────────────────────

	const appearanceOptions: { value: Appearance; label: string; icon: typeof IconSun }[] = [
		{ value: 'light', label: 'Light', icon: IconSun },
		{ value: 'dark', label: 'Dark', icon: IconMoon },
		{ value: 'system', label: 'System', icon: IconDeviceDesktop }
	];

	// ── Relay pool (spec §8: 1–4 entries, user-editable) ─────────────────────

	// A misconfigured env can hand the store fewer than RELAY_MIN relays
	// (the editor enforces bounds only on commit) — pad the drafts with
	// empty rows so the editor always shows itself at the valid floor.
	function padRelayDrafts(drafts: string[]): string[] {
		while (drafts.length < RELAY_MIN) drafts.push('');
		return drafts;
	}

	let relayDrafts = $state<string[]>(padRelayDrafts([...settings.relays]));
	let relayError = $state('');
	/** Save truth (issue #131, spec §2 never-lie): what the last save actually
	 * did, rendered once under the pool editor. */
	const note = $derived(persistNote(settings.persistState));
	/** True while a relay row carries typed-but-uncommitted text (#131): the
		* rebase $effect below must hold drafts then, not follow the pool. */
	let dirty = $state(false);
	// Pristine drafts follow the committed pool: the dialog can mount before
	// settings.ready() resolves, and pre-hydration it would otherwise show the
	// default pool while the hydrated one lands underneath — the editor showing
	// anything other than settings.relays is exactly the #131 lie. Dirty drafts
	// (user typing) are the fresher truth and stay put; the flip back to
	// pristine after a commit or revert makes this re-run harmlessly.
	// Drafts are read untracked (issue #151): they are this effect's OUTPUT,
	// so tracking them would re-run the effect on its own write. The rule
	// itself is the shared pure one — a foreground refresh from another tab
	// now moves the pool under an open editor, and only a dirty editor may
	// keep what it has.
	$effect(() => {
		const rebased = rebaseRelayDrafts(untrack(() => relayDrafts), settings.relays, dirty);
		if (rebased !== null) relayDrafts = padRelayDrafts(rebased);
	});
	// Backdrop close applies ONLY when the press itself started on the
	// backdrop — a text-selection drag that leaves the dialog would
	// otherwise close it with uncommitted drafts.
	let backdropPressed = false;

	async function commitRelays(): Promise<void> {
		// Blank drafts (padded-to-floor rows, or a row the user emptied) are
		// "not entered yet", never a payload — committing them as entries would
		// throw a spurious validation error on an innocent blur.
		const drafts = relayDrafts.map((u) => u.trim()).filter((u) => u !== '');
		// Identical list (blur with no edit, or a revert already applied):
		// there is nothing to save; the finally below still rebuilds the
		// padded view of the committed pool.
		const unchanged = sameRelayPool(drafts, settings.relays);
		try {
			// Save failures don't throw (SaveOutcome → persistState, rendered by
			// the footer) — only validation reaches this catch, before any
			// mutation, so settings.relays is still the last good pool.
			if (!unchanged) await settings.setRelays(drafts);
			relayError = '';
			// Committed truth: blanks dropped, floor padded.
			relayDrafts = padRelayDrafts([...settings.relays]);
			dirty = false;
		} catch (error) {
			// KEEP the draft on a rejected edit (delta/spec review): the pool is
			// untouched either way, so the #131 invariant (queried set ==
			// committed set) already holds — while wiping the buffer would
			// destroy typed input AND leave the error naming a list that is no
			// longer on screen. Draft stays dirty so the hydrate rebase never
			// overwrites it; the next clean commit clears both.
			relayError = error instanceof Error ? error.message : String(error);
		}
	}

	function removeRelay(index: number): void {
		relayDrafts.splice(index, 1);
		void commitRelays();
	}

	function addRelay(): void {
		relayDrafts.push('');
	}

	/** Close-with-commit (#131): blur before unmounting. Chrome moves focus on
		* mousedown so the row's onblur already fired by click time; Safari does
		* NOT move focus on click, so without this a typed-but-unblurred relay
		* would die silently with the dialog (the Esc path in shell.svelte.ts
		* blurs first for the same reason). */
	function closeDialog(): void {
		(globalThis.document?.activeElement as HTMLElement | null)?.blur?.();
		onClose();
	}

	// ── Trusted publishers (spec §2 admission, ADR 0004) ─────────────────────

	// Same editor contract as the relay pool: the rows ARE the draft list, Add
	// appends a blank row, Enter/blur commits the whole list, Delete splices a
	// row and commits. The store validates the atomic list and derives the
	// local additions/removals against the reviewed base.
	let trustDrafts = $state<string[]>([]);
	let trustDirty = $state(false);
	let trustError = $state('');
	/** Save truth for the trust list: same never-lie mapping as the pool. */
	const trustNote = $derived(persistNote(trust.persistState));
	const canResetTrust = $derived(
		trust.overrides.added.length + trust.overrides.removed.length > 0
	);

	$effect(() => {
		// The dialog can mount before the boot barrier resolves; ready() is the
		// one-shot hydrate and must not leave the persisted list unseen.
		void trust.ready();
	});
	$effect(() => {
		const committed = trust.publishers.map((publisher) => publisherNpub(publisher.pubkey));
		if (trustDirty) return;
		const current = untrack(() => trustDrafts);
		if (
			current.length === committed.length &&
			current.every((value, index) => value === committed[index])
		) {
			return;
		}
		trustDrafts = committed;
	});

	/** Kind-0 identity per committed publisher. The name line above the input
	 * is the primary display; `pending` only before the first answer, so a
	 * refresh never repaints a known name with a skeleton. */
	type NameState =
		| { state: 'pending' }
		| { state: 'found'; name: string }
		| { state: 'missing' }
		| { state: 'unasked' };
	let names = $state<Record<string, NameState>>({});
	const namePending = new Set<string>();

	async function loadName(pubkey: string, refresh: boolean): Promise<void> {
		const current = names[pubkey];
		// A normal open/add read is local-first; an explicit click or relay
		// change forces the relay read. A pending name already covers both.
		if (!refresh && current !== undefined && current.state !== 'unasked') return;
		if (namePending.has(pubkey)) return;
		namePending.add(pubkey);
		if (current === undefined) names = { ...names, [pubkey]: { state: 'pending' } };
		try {
			const profile = await getProfile(pubkey, { refresh });
			const name = profile?.name?.trim();
			const next: NameState = name
				? { state: 'found', name }
				: profile === null
					? { state: 'missing' }
					: { state: 'unasked' };
			const previous = names[pubkey];
			if (
				previous !== undefined &&
				previous.state === next.state &&
				(previous.state !== 'found' || (next.state === 'found' && previous.name === next.name))
			) {
				return;
			}
			names = { ...names, [pubkey]: next };
		} finally {
			namePending.delete(pubkey);
		}
	}

	/** What the line above the input says: the kind-0 name when found, the
	 * curated seed label for a bundled row, and an explicit miss only for a
	 * locally added key. A genuinely unasked lookup claims nothing. */
	function nameFor(pubkey: string, label: string): { text: string; pending: boolean } {
		const state = names[pubkey];
		const bundled = !trust.overrides.added.includes(pubkey);
		if (state?.state === 'found') return { text: state.name, pending: false };
		if (state?.state === 'missing') {
			return { text: bundled ? label : 'No kind-0 profile', pending: false };
		}
		if (state?.state === 'pending' || state === undefined) {
			return { text: bundled ? label : '', pending: !bundled };
		}
		return { text: bundled ? label : '', pending: false };
	}

	// Open/add: read every committed key (cache is fine). A relay-pool edit is
	// an explicit "look again": force the relay read for every key. Clicking or
	// focusing a row does the same for that key.
	let lastPool: string | null = null;
	$effect(() => {
		const pool = settings.relays.join('\n');
		const refresh = lastPool !== null && lastPool !== pool;
		lastPool = pool;
		for (const publisher of trust.publishers) {
			void untrack(() => loadName(publisher.pubkey, refresh));
		}
	});

	async function commitTrust(): Promise<void> {
		// Blank rows are "not entered yet", never a payload (same as relays).
		const drafts = trustDrafts.map((value) => value.trim()).filter((value) => value !== '');
		const result = await trust.setTrusted(drafts);
		if (!result.ok) {
			// Keep the user's text and the error naming it; the committed list
			// is untouched.
			trustError = result.message;
			return;
		}
		trustError = '';
		// Committed truth, canonical npub spelling: a pasted hex/nprofile
		// becomes its npub.
		trustDrafts = trust.publishers.map((publisher) => publisherNpub(publisher.pubkey));
		trustDirty = false;
	}

	function removeTrust(index: number): void {
		trustDrafts.splice(index, 1);
		void commitTrust();
	}

	function resetPublishers(): void {
		trustError = '';
		void trust.reset().then(() => {
			trustDrafts = trust.publishers.map((publisher) => publisherNpub(publisher.pubkey));
			trustDirty = false;
		});
	}

	// ── Data (spec §6: one Clear-all action) ─────────────────────────────────

	async function clearAll(): Promise<void> {
		// The key is not in IndexedDB, so the store wipe cannot reach it (§6).
		clearSessionKey();
		await clearAllLocalData();
		location.reload();
	}
</script>

<div
	class="fixed inset-0 z-50 flex items-center justify-center bg-black/20"
	style:animation="fade-in 180ms ease-out both"
	onmouseup={(event) => {
		// Decide on mouseup, never click: a drag's click dispatches to the
		// press/release COMMON ANCESTOR — the overlay — so a click handler
		// would close the dialog even when the release landed inside the
		// panel. mouseup's target is the real release point: only press AND
		// release both on the overlay closes (Svelte a11y demands a keyboard
		// route too — Escape in the shell map is it, shell.svelte.ts).
		if (backdropPressed && event.target === event.currentTarget) closeDialog();
		backdropPressed = false;
	}}
	onmousedown={(event) => (backdropPressed = event.button === 0 && event.target === event.currentTarget)}
	role="presentation"
>
	<div
		class="max-h-[85dvh] w-[26rem] overflow-y-auto rounded-window bg-surface p-4 shadow-overlay"
		style:animation="pop-in 180ms cubic-bezier(0.23,1,0.32,1) both"
		role="dialog"
		aria-modal="true"
		aria-label="Settings"
	>
		<div class="mb-3 flex items-center">
			<span class="flex-1 text-[14px] font-semibold text-ink">Settings</span>
			<KeyHint
				label="Close settings"
				side="bottom"
				onclick={closeDialog}
				class="primitive-icon-button text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink"
			>
				<IconX size={16} stroke-width={2} />
			</KeyHint>
		</div>

		<!-- AI provider (spec §5) -->
		<section class="mb-4">
			<h3 class="mb-2 text-[12px] font-semibold tracking-wide text-ink-3 uppercase">AI provider</h3>
			<label for="settings-endpoint" class="mb-1 block text-[12.5px] text-ink-2">Endpoint</label>
			<input
				id="settings-endpoint"
				bind:this={endpointEl}
				bind:value={endpointDraft}
				oninput={() => (endpointDirty = true)}
				onblur={commitEndpoint}
				onkeydown={(event) => event.key === 'Enter' && commitEndpoint()}
				spellcheck="false"
				class="mb-3 w-full rounded-control bg-field px-2 py-1.5 font-mono text-[12.5px] text-ink shadow-hairline outline-none transition-shadow duration-150 placeholder:text-ink-2 focus:shadow-card"
			/>

			<label for="settings-key" class="mb-1 block text-[12.5px] text-ink-2">API key</label>
			<KeyField
				id="settings-key"
				value={settings.apiKey}
				oninput={(value) => settings.setApiKey(value)}
			/>
			<!-- spec §5 disclosure + the §6 storage truth, both at the field -->
			<p class="mt-1.5 text-[11.5px] leading-relaxed text-ink-3">
				Everything you send — event contents, your questions, chat — goes to this endpoint
				provider. Kept in this tab only: a reload keeps it, closing the tab clears it.
			</p>

			<span id="settings-model-label" class="mt-3 mb-1 block text-[12.5px] text-ink-2">Model</span>
			{#if settings.apiKey === ''}
				<input
					disabled
					value={settings.model}
					placeholder="Set an API key to load models from the endpoint"
					class="w-full rounded-control bg-field px-2 py-1.5 text-[12.5px] text-ink-3 shadow-hairline"
				/>
			{:else}
				<Combobox.Root
					type="single"
					value={settings.model}
					allowDeselect={false}
					onValueChange={(value) => {
						autoSelected = null;
						void settings.setModel(value);
						// bits-ui mirrors the picked label into its internal input
						// text; keep the local filter in the same state.
						modelInput = value;
					}}
					items={filteredModels}
				>
					<div
						class="flex items-center rounded-control bg-field shadow-hairline transition-shadow duration-150 focus-within:shadow-card"
					>
						<Combobox.Input
							aria-labelledby="settings-model-label"
							aria-controls="settings-model-listbox"
							placeholder={modelState === 'loading' ? 'Loading models…' : 'Search models'}
							defaultValue={modelInput}
							oninput={(event) => (modelInput = event.currentTarget.value)}
							class="min-w-0 flex-1 bg-transparent px-2 py-1.5 font-mono text-[12.5px] text-ink outline-none placeholder:text-ink-2"
						/>
						<Combobox.Trigger
							class="primitive-icon-button mr-0.5 text-ink-3 hover:bg-hover hover:text-ink"
							aria-label="Show models"
						>
							<IconChevronDown size={14} stroke-width={2} />
						</Combobox.Trigger>
					</div>
					<Combobox.Portal>
						<Combobox.Content
							aria-label="Models"
							class="z-50 max-h-48 w-[var(--bits-floating-anchor-width)] min-w-48 overflow-y-auto rounded-card bg-surface p-1 shadow-overlay"
							sideOffset={4}
						>
							<!-- bits-ui renders the listbox inside a floating wrapper whose
							 * generated id is not forwarded to the listbox; the editable
							 * combobox needs a stable aria-controls target. The child
							 * snippet is the library's own escape hatch: render the same
							 * wrapper/listbox pair and pin the listbox id. -->
							{#snippet child({ props, wrapperProps })}
								<div {...wrapperProps}>
									<div {...props} id="settings-model-listbox">
										<Combobox.Viewport>
											{#each filteredModels as model (model.value)}
												<Combobox.Item
													value={model.value}
													label={model.label}
													class="flex cursor-pointer items-center gap-1.5 rounded-control px-2 py-1.5 text-[12.5px] text-ink data-highlighted:bg-hover"
												>
													{#snippet children({ selected })}
														<span class="w-3.5 text-ink-2">
															{#if selected}<IconCheck size={13} stroke-width={2.5} />{/if}
														</span>
														<span class="font-mono">{model.label}</span>
													{/snippet}
												</Combobox.Item>
											{:else}
												<div class="px-2 py-1.5 text-[12.5px] text-ink-3">
													{modelState === 'loading'
														? 'Loading models…'
														: modelState === 'error'
															? modelError
															: 'No matching models.'}
												</div>
											{/each}
										</Combobox.Viewport>
									</div>
								</div>
							{/snippet}
						</Combobox.Content>
					</Combobox.Portal>
				</Combobox.Root>
				{#if modelState === 'error'}
					<p class="mt-1.5 text-[11.5px] text-red-ink">{modelError}</p>
				{:else if modelState === 'ready' && models.length === 0}
					<p class="mt-1.5 text-[11.5px] text-ink-3">The endpoint reported no models.</p>
				{/if}
				<!-- Guidance (issue #107): interpretation runs inside fixed time budgets;
					a reasoning-class model spends them on hidden thinking instead. -->
				<p class="mt-1.5 text-[11.5px] text-ink-3">
					Reasoning-class models think before they answer and can exceed the fill budget — a
					fast model interprets best.
				</p>
			{/if}
		</section>

		<!-- Appearance -->
		<section class="mb-4">
			<h3 class="mb-2 text-[12px] font-semibold tracking-wide text-ink-3 uppercase">Appearance</h3>
			<div class="flex gap-0.5 rounded-control bg-field p-0.5 shadow-hairline" role="group" aria-label="Appearance">
				{#each appearanceOptions as option (option.value)}
					<button
						type="button"
						aria-pressed={settings.appearance === option.value}
						onclick={() => void settings.setAppearance(option.value)}
						class="flex flex-1 items-center justify-center gap-1.5 rounded-[6px] py-1 text-[12.5px] transition-colors duration-150 {settings.appearance ===
						option.value
							? 'bg-surface text-ink shadow-btn'
							: 'text-ink-2 hover:text-ink'}"
					>
						<option.icon size={13} stroke-width={2} />
						{option.label}
					</button>
				{/each}
			</div>
		</section>

		<!-- Relay pool -->
		<section class="mb-4">
			<h3 class="mb-2 text-[12px] font-semibold tracking-wide text-ink-3 uppercase">Relays</h3>
			<div class="flex flex-col gap-1.5">
				{#each relayDrafts as relay, index (index)}
					<div class="flex items-center gap-1">
						<input
							bind:value={relayDrafts[index]}
							oninput={() => (dirty = true)}
							onblur={() => void commitRelays()}
							placeholder="wss://…"
							spellcheck="false"
							class="min-w-0 flex-1 rounded-control bg-field px-2 py-1.5 font-mono text-[12.5px] text-ink shadow-hairline outline-none transition-shadow duration-150 placeholder:text-ink-2 focus:shadow-card"
						/>
						<KeyHint
							label="Remove relay"
							side="left"
							disabled={relayDrafts.length <= RELAY_MIN}
							onclick={() => removeRelay(index)}
							class="primitive-icon-button text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-red disabled:opacity-40"
						>
							<IconTrash size={14} stroke-width={2} />
						</KeyHint>
					</div>
				{/each}
			</div>
			{#if relayDrafts.length < RELAY_MAX}
				<button
					type="button"
					onclick={addRelay}
					class="mt-1.5 flex items-center gap-1 text-[12.5px] text-ink-2 transition-colors duration-150 hover:text-ink"
				>
					<IconPlus size={13} stroke-width={2} /> Add relay
				</button>
			{/if}
			{#if relayError}
				<p class="mt-1.5 text-[11.5px] text-red-ink">{relayError}</p>
			{/if}
			<p class="mt-1 text-[11.5px] text-ink-3">{RELAY_MIN}–{RELAY_MAX} relays.</p>
			<!-- Save truth (issue #131, spec §2 never-lie): renders what the
				last save actually did, replacing the stale auto-save claim. -->
			{#if note}
				<p class="mt-0.5 font-mono text-[11.5px] text-ink-3">{note}</p>
			{/if}
		</section>

		<!-- Trusted publishers (spec §2 admission, ADR 0004) -->
		<section class="mb-4">
			<h3 class="mb-2 text-[12px] font-semibold tracking-wide text-ink-3 uppercase">Trusted publishers</h3>
			<div class="flex max-h-[200px] flex-col gap-1.5 overflow-y-auto" data-trust-list>
				{#each trustDrafts as draft, index (index)}
					{@const committed = trust.publishers[index]}
					{@const identity = committed ? nameFor(committed.pubkey, committed.label) : null}
					<div
						class="flex items-start gap-1"
						role="group"
						data-trust-row
						data-pubkey={committed?.pubkey ?? ''}
						onfocusin={() => committed && void loadName(committed.pubkey, true)}
					>
						<div class="min-w-0 flex-1">
							<span
								id={`trust-name-${index}`}
								data-trust-name
								class="mb-0.5 block min-h-[15px] truncate font-sans text-[11.5px] leading-[1.3] text-ink"
							>
								{#if identity?.pending}
									<span class="inline-block h-[7px] w-24 rounded bg-inset" aria-hidden="true"></span>
								{:else}
									{identity?.text ?? ''}
								{/if}
							</span>
							<input
								bind:value={trustDrafts[index]}
								oninput={() => (trustDirty = true)}
								onblur={() => void commitTrust()}
								onkeydown={(event) => event.key === 'Enter' && void commitTrust()}
								placeholder="npub, nprofile, or 64-char hex"
								aria-label="Publisher key"
								aria-describedby={`trust-name-${index}`}
								spellcheck="false"
								class="min-w-0 w-full rounded-control bg-field px-2 py-1.5 font-mono text-[12.5px] text-ink shadow-hairline outline-none transition-shadow duration-150 placeholder:text-ink-3 focus:shadow-card"
							/>
						</div>
						<KeyHint
							label="Remove publisher"
							side="left"
							onclick={() => removeTrust(index)}
							class="primitive-icon-button mt-[17px] shrink-0 text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-red"
						>
							<IconTrash size={14} stroke-width={2} />
						</KeyHint>
					</div>
				{:else}
					<p class="py-1 text-[11.5px] text-ink-3">No publishers trusted.</p>
				{/each}
			</div>
			<button
				type="button"
				onclick={() => {
					trustDrafts.push('');
					trustDirty = true;
				}}
				class="mt-1.5 flex items-center gap-1 text-[12.5px] text-ink-2 transition-colors duration-150 hover:text-ink"
			>
				<IconPlus size={13} stroke-width={2} /> Add publisher
			</button>
			{#if trustError}
				<p class="mt-1.5 text-[11.5px] text-red" data-trust-error>{trustError}</p>
			{/if}
			{#if canResetTrust}
				<button
					type="button"
					onclick={resetPublishers}
					class="mt-1.5 text-[12.5px] text-ink-2 transition-colors duration-150 hover:text-ink"
				>
					Reset to the project list
				</button>
			{/if}
			<!-- Save truth (spec §2 never-lie), same footer as the pool editor. -->
			{#if trustNote}
				<p class="mt-0.5 font-mono text-[11.5px] text-ink-3" data-trust-note>{trustNote}</p>
			{/if}
		</section>

		<!-- Data (spec §6) -->
		<section>
			<h3 class="mb-2 text-[12px] font-semibold tracking-wide text-ink-3 uppercase">Local data</h3>
			<p class="mb-2 text-[11.5px] leading-relaxed text-ink-3">
				Settings, sessions, and interpretations live unencrypted in this browser's IndexedDB, best-effort — the browser may evict them, and private windows keep nothing.
			</p>
			<button
				type="button"
				onclick={() => void clearAll()}
				class="rounded-control bg-red-tint px-2.5 py-1.5 text-[12.5px] font-medium text-red-ink transition-colors duration-150 hover:bg-red-ink hover:text-white"
			>
				Clear all local data
			</button>
		</section>
	</div>
</div>
