<script lang="ts">
	import './layout.css';
	import { Button } from '@atmo-dev/kit';
	import { logout } from '@svelte-atproto/oauth/client';
	import type { LayoutProps } from './$types';

	let { data, children }: LayoutProps = $props();
	let failed = $state(false);
</script>

<svelte:head>
	<title>Private status</title>
</svelte:head>

<div class="mx-auto flex min-h-dvh max-w-xl flex-col gap-8 px-5 py-8">
	{#if data.viewer}
		<nav class="flex items-center justify-between gap-4 text-sm">
			<a href="/" class="font-medium">Private status</a>
			<span class="flex items-center gap-3">
				<span class="text-base-500 max-w-48 truncate">{data.viewer.name}</span>
				<Button
					variant="ghost"
					size="sm"
					onclick={() => logout().catch(() => (failed = true))}>Sign out</Button
				>
			</span>
		</nav>
		{#if failed}
			<p role="alert" class="text-sm text-red-600 dark:text-red-400">
				Couldn’t sign out. Try again.
			</p>
		{/if}
	{/if}
	{@render children()}
</div>
