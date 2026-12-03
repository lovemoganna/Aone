<script lang="ts">
    import { onMount } from 'svelte';
    import { diffLines } from 'diff';
    import {
        githubFileUrl,
        githubFolderUrl,
        loadGitHubAsset,
        prepareGitHubAsset,
        type ExistingGitHubAsset,
        type GitHubAsset,
        type GitHubAssetKind,
        type GitHubAssetSource,
    } from '$lib/services/githubAssets';

    let {
        kind,
        initialSource,
        findExisting,
        onSave,
        onClose,
    }: {
        kind: GitHubAssetKind;
        initialSource?: GitHubAssetSource;
        findExisting: (source: GitHubAssetSource) => ExistingGitHubAsset | undefined;
        onSave: (asset: GitHubAsset) => void;
        onClose: () => void;
    } = $props();

    let dialog: HTMLDialogElement;
    let link = $state('');
    let asset = $state<GitHubAsset>();
    let error = $state('');
    let loading = $state(false);
    let request: AbortController | undefined;

    let existing = $derived(asset && findExisting(asset.source));
    let prepared = $derived(asset && prepareGitHubAsset(asset, existing, kind));
    let repairMetadata = $derived(!!asset?.hasMetadata && !!existing && !existing.source.metadataParsed);
    let unchanged = $derived(!!existing && existing.source.blobSha === asset?.source.blobSha && !repairMetadata);
    let changes = $derived(prepared && existing && !unchanged && existing.content !== prepared.content
        ? diffLines(existing.content, prepared.content, { maxEditLength: 2000 })
        : undefined);

    onMount(() => {
        dialog.showModal();
        if (initialSource) {
            link = githubFileUrl(initialSource);
            void fetchPreview();
        }
        return () => request?.abort();
    });

    async function fetchPreview() {
        request?.abort();
        const current = new AbortController();
        request = current;
        error = '';
        asset = undefined;
        loading = true;
        try {
            const result = await loadGitHubAsset(link, kind, current.signal);
            if (!current.signal.aborted) asset = result;
        } catch (cause) {
            if (!current.signal.aborted) {
                error = cause instanceof TypeError
                    ? '无法读取 GitHub，请检查网络与文件编码后重试。'
                    : cause instanceof Error ? cause.message : '无法读取 GitHub 文件。';
            }
        } finally {
            if (request === current) loading = false;
        }
    }

    function clearPreview() {
        request?.abort();
        asset = undefined;
        error = '';
    }

    function save() {
        if (!prepared || unchanged) return;
        try {
            onSave(prepared);
            onClose();
        } catch (cause) {
            error = cause instanceof Error ? cause.message : '保存失败。';
        }
    }
</script>

<dialog
    bind:this={dialog}
    aria-labelledby="github-import-title"
    class="m-auto max-h-[90dvh] w-[calc(100%_-_2rem)] max-w-3xl rounded-xl border border-slate-200 bg-white p-0 text-slate-900 shadow-xl backdrop:bg-black/50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
    oncancel={(event) => {
        event.preventDefault();
        onClose();
    }}
>
    <div class="space-y-4 p-5 sm:p-6">
        <h2 id="github-import-title" class="text-lg font-semibold">
            {initialSource ? '检查 GitHub 更新' : '从 GitHub 导入'}
        </h2>
        <form class="space-y-2" onsubmit={(event) => {
            event.preventDefault();
            void fetchPreview();
        }}>
            <label for="github-asset-url" class="block text-sm font-medium">
                {kind === 'prompt' ? 'GitHub 文件链接（.md 或 .org）' : 'GitHub 文件链接（SKILL.md）'}
            </label>
            <div class="flex flex-col gap-2 sm:flex-row">
                <input
                    id="github-asset-url"
                    type="url"
                    required
                    bind:value={link}
                    oninput={clearPreview}
                    placeholder="https://github.com/…/blob/…"
                    class="min-w-0 flex-1 rounded-lg border border-slate-300 bg-transparent px-3 py-2 text-sm dark:border-slate-600"
                />
                <button type="submit" disabled={loading} class="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50">
                    {loading ? '正在读取…' : '读取预览'}
                </button>
            </div>
        </form>

        {#if error}
            <p role="alert" class="text-sm text-red-700 dark:text-red-300">{error}</p>
        {/if}

        {#if prepared}
            {@const source = prepared.source}
            <section aria-label="GitHub 内容预览" class="space-y-2">
                <h3 class="break-words font-semibold">{prepared.title}</h3>
                {#if prepared.description}
                    <p class="break-words text-sm text-slate-600 dark:text-slate-300">{prepared.description}</p>
                {/if}
                {#if source.category || prepared.tags.length}
                    <div class="flex flex-wrap gap-2 text-xs">
                        {#if source.category}<span class="rounded bg-indigo-50 px-2 py-1 dark:bg-indigo-950">分类 · {source.category}</span>{/if}
                        {#each prepared.tags as tag}
                            <span class="rounded bg-slate-100 px-2 py-1 dark:bg-slate-800">#{tag}</span>
                        {/each}
                    </div>
                {/if}
                <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
                    <a href={githubFileUrl(source, source.commitSha)} target="_blank" rel="noopener noreferrer" class="break-all underline">
                        {source.owner}/{source.repo} · {source.ref} · {source.path}
                    </a>
                    <span class="font-mono" title={source.commitSha}>{source.commitSha.slice(0, 12)}</span>
                    {#if kind === 'skill'}
                        <a href={githubFolderUrl(source)} target="_blank" rel="noopener noreferrer" class="underline">查看同版本的配套文件</a>
                    {/if}
                </div>
                {#if unchanged}
                    <p role="status" class="text-sm text-slate-600 dark:text-slate-300">GitHub 文件与已收录的版本相同。</p>
                {:else}
                    {#if existing}
                        <p class="text-sm text-slate-600 dark:text-slate-300">
                            {repairMetadata && existing.source.blobSha === source.blobSha
                                ? '已识别此条目的文件头信息，确认后即可整理。'
                                : changes ? '以下差异以当前本地正文为基准。确认后将使用 GitHub 正文。' : '确认后将使用下方的 GitHub 正文。'}
                        </p>
                    {/if}
                    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users need to scroll the preview.) -->
                    <pre aria-label={changes ? '正文差异' : '文件正文'} tabindex="0" class="max-h-[44dvh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs leading-relaxed dark:border-slate-700 dark:bg-slate-950">{#if changes}{#each changes as change}<span
                        class:bg-emerald-100={change.added}
                        class:bg-red-100={change.removed}
                        class:dark:bg-emerald-950={change.added}
                        class:dark:bg-red-950={change.removed}
                        class:line-through={change.removed}
                    >{change.value}</span>{/each}{:else}{prepared.content}{/if}</pre>
                {/if}
            </section>
        {/if}

        <div class="flex flex-wrap justify-end gap-2">
            <button type="button" onclick={onClose} class="rounded-lg border border-slate-300 px-4 py-2 text-sm hover:bg-slate-100 dark:border-slate-600 dark:hover:bg-slate-800">关闭</button>
            {#if asset && !unchanged}
                <button type="button" onclick={save} class="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">
                    {existing ? '确认更新' : '确认收录'}
                </button>
            {/if}
        </div>
    </div>
</dialog>
