<script lang="ts">
	import { onMount } from 'svelte';
	import { enhance } from '$app/forms';
	import { Button, Input, LoginForm } from '@atmo-dev/kit';
	import { login } from '@svelte-atproto/oauth/client';
	import { circlePath } from '#lib/status/ids.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let ready = $state(false);
	let creating = $state(false);
	onMount(() => {
		ready = true;
	});
</script>

{#if data.viewer}
	<main class="flex flex-col gap-8">
		{#if data.circles.length}
			<ul class="divide-base-200 dark:divide-base-800 divide-y">
				{#each data.circles as circle (circle.uri)}
					<li>
						<a
							href={circlePath(circle.owner.did, circle.key)}
							class="flex items-baseline justify-between gap-4 py-3"
						>
							<span class="font-medium">{circle.key}</span>
							<span class="text-base-500 truncate text-sm">
								{circle.mine ? 'yours' : circle.owner.name}
							</span>
						</a>
					</li>
				{/each}
			</ul>
		{:else}
			<p class="text-base-500">No circles yet. Make one, or ask someone to add you to theirs.</p>
		{/if}

		<form
			method="POST"
			action="?/create"
			class="flex items-end gap-2"
			use:enhance={() => {
				creating = true;
				return async ({ update }) => {
					await update();
					creating = false;
				};
			}}
		>
			<label class="flex flex-1 flex-col gap-1 text-sm">
				New circle
				<Input name="name" placeholder="Name" required maxlength={48} autocomplete="off" />
			</label>
			<Button type="submit" loading={creating}>Create</Button>
		</form>
		{#if form?.message}
			<p role="alert" class="text-sm text-red-600 dark:text-red-400">{form.message}</p>
		{/if}

		<p class="text-base-400 text-xs">List read from the index in {data.listMs} ms.</p>
	</main>
{:else}
	<main class="my-auto flex flex-col gap-4">
		<h1 class="text-2xl font-semibold">Private status</h1>
		<p class="text-base-500">
			Share a status emoji with a few people. Only the people in a circle can see it.
		</p>
		{#if data.authError}
			<p role="alert" class="text-sm text-red-600 dark:text-red-400">
				Sign-in couldn’t be completed. Your account’s server may not support private spaces yet.
			</p>
		{/if}
		<!-- This callback runs in the browser only; it must not submit before hydration. -->
		<LoginForm
			inert={!ready}
			login={(identifier) => login(identifier, { returnTo: '/' })}
			showHeader={false}
			showApps={false}
		/>
	</main>
{/if}
