<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { Avatar, Button, Input } from '@atmo-dev/kit';
	import { SUGGESTED } from '#lib/status/ids.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let circle = $derived(data.circle);
	let me = $derived(circle.members.find((member) => member.did === data.viewer?.did));
	let busy = $state('');
	let live = $state<{ ms: number; requests: number } | null>(null);

	let failed = $state('');
	// These two buttons need the page's script; they stay off until it runs.
	let ready = $state(false);
	$effect(() => {
		ready = true;
	});

	// Runs one form action at a time and shows which.
	const act = (name: string) => () => {
		busy = name;
		failed = '';
		return async ({ update }: { update: () => Promise<void> }) => {
			await update();
			busy = '';
		};
	};

	async function post(name: 'sync' | 'live') {
		busy = name;
		failed = '';
		try {
			const response = await fetch(`${page.url.pathname}/${name}`, { method: 'POST' });
			if (!response.ok) throw new Error();
			if (name === 'live') live = await response.json();
			else await invalidateAll();
		} catch {
			failed = name === 'live' ? 'The live read failed.' : 'Couldn’t sync just now.';
		}
		busy = '';
	}

	// Shows news while the page is open. Where the members' servers tell the index about a
	// change (a deployed app), reading the index again is enough. Without a public address
	// they cannot, so the page has the index ask them.
	$effect(() => {
		const path = page.url.pathname;
		const notified = circle.timing.notified;
		const timer = setInterval(async () => {
			if (busy || document.hidden) return;
			if (!notified) {
				const response = await fetch(`${path}/sync`, { method: 'POST' }).catch(() => null);
				if (!response?.ok) return;
			}
			if (!busy) await invalidateAll();
		}, 15_000);
		return () => clearInterval(timer);
	});

	const time = (iso: string | null) =>
		iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
</script>

<main class="flex flex-col gap-8">
	<h1 class="text-2xl font-semibold">{circle.key}</h1>

	<ul class="flex flex-col gap-3" aria-label="Members">
		{#each circle.members as member (member.did)}
			<li class="flex items-center gap-3" data-member={member.handle ?? member.did}>
				<span class="w-9 text-center text-3xl" aria-label="Status">{member.status ?? '·'}</span>
				<Avatar name={member.name} src={member.avatar ?? undefined} size={32} />
				<span class="min-w-0 flex-1">
					<span class="block truncate">{member.name}</span>
					<span class="text-base-500 block truncate text-xs">
						{member.owner ? 'owner' : ''}
						{member.status ? time(member.since) : 'no status yet'}
					</span>
				</span>
				{#if circle.mine && !member.owner}
					<form method="POST" action="?/remove" use:enhance={act(`remove ${member.did}`)}>
						<input type="hidden" name="did" value={member.did} />
						<Button
							type="submit"
							variant="ghost"
							size="sm"
							loading={busy === `remove ${member.did}`}
							aria-label={`Remove ${member.name}`}>Remove</Button
						>
					</form>
				{/if}
			</li>
		{/each}
	</ul>
	{#if circle.membersCapped}
		<p class="text-base-500 text-sm">There are more members than shown here.</p>
	{/if}

	<form
		method="POST"
		action="?/status"
		class="flex flex-wrap items-center gap-2"
		use:enhance={act('status')}
		aria-label="Your status"
	>
		{#each SUGGESTED as emoji (emoji)}
			<button
				type="submit"
				name="status"
				value={emoji}
				disabled={busy !== ''}
				aria-pressed={me?.status === emoji}
				class="hover:bg-base-200 dark:hover:bg-base-800 aria-pressed:bg-accent-100 dark:aria-pressed:bg-accent-950 size-11 rounded-full text-2xl disabled:opacity-50"
				>{emoji}</button
			>
		{/each}
	</form>

	{#if circle.mine}
		<form method="POST" action="?/add" class="flex items-end gap-2" use:enhance={act('add')}>
			<label class="flex flex-1 flex-col gap-1 text-sm">
				Add someone
				<Input name="handle" placeholder="their.handle" required autocomplete="off" />
			</label>
			<Button type="submit" variant="secondary" loading={busy === 'add'}>Add</Button>
		</form>
	{/if}

	{#if failed || form?.message}
		<p role="alert" class="text-sm text-red-600 dark:text-red-400">{failed || form?.message}</p>
	{/if}

	<section class="text-base-500 flex flex-col gap-2 text-xs" aria-label="Timing">
		<p>
			Read from the index in <span data-timing="index">{circle.timing.readMs}</span> ms{circle
				.timing.confirmed
				? ', after checking your access with the owner’s server'
				: ''}.
			{#if live}
				Live from {circle.members.length > 1 ? 'the members’ servers' : 'the server'}:
				<span data-timing="live">{live.ms}</span> ms, {live.requests} requests.
			{/if}
		</p>
		<p>
			{#if circle.timing.syncedAt}Synced at {time(circle.timing.syncedAt)}.{/if}
			{#if circle.timing.failedWriters}
				{circle.timing.failedWriters} member’s server didn’t answer; their status may be old.
			{/if}
		</p>
		<div class="flex gap-2">
			<Button
				variant="secondary"
				size="sm"
				loading={busy === 'live'}
				disabled={!ready || busy !== ''}
				onclick={() => post('live')}>Compare with a live read</Button
			>
			<Button
				variant="ghost"
				size="sm"
				loading={busy === 'sync'}
				disabled={!ready || busy !== ''}
				onclick={() => post('sync')}>Sync now</Button
			>
		</div>
	</section>

	{#if circle.mine}
		<form
			method="POST"
			action="?/delete"
			use:enhance={({ cancel }) => {
				if (!confirm('Delete this circle for everyone?')) return cancel();
				return act('delete')();
			}}
		>
			<Button type="submit" variant="link" size="sm" loading={busy === 'delete'}
				>Delete circle</Button
			>
		</form>
	{/if}
</main>
