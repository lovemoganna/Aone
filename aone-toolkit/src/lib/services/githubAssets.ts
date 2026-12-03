import { JSON_SCHEMA, load } from 'js-yaml';
import { Lexer, type Token, type Tokens } from 'marked';

export type GitHubAssetKind = 'prompt' | 'skill';

type GitHubFile = {
    owner: string;
    repo: string;
    ref: string;
    path: string;
};

export type GitHubAssetSource = GitHubFile & {
    commitSha: string;
    blobSha: string;
    title?: string;
    category?: string;
    metadataParsed?: true;
};

export type GitHubAsset = {
    source: GitHubAssetSource;
    content: string;
    title: string;
    description: string;
    tags: string[];
    hasMetadata: boolean;
};

export type ExistingGitHubAsset = Pick<GitHubAsset, 'title' | 'description' | 'content' | 'source'>;

const github = 'https://github.com';
const api = 'https://api.github.com';
const maxFileSize = 256 * 1024;
const shaPattern = /^[a-f0-9]{40}$/i;

function encodePath(path: string) {
    return path.split('/').map(encodeURIComponent).join('/');
}

function repositoryUrl(source: GitHubFile) {
    return `${github}/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}`;
}

export function githubFileUrl(source: GitHubFile, revision = source.ref) {
    return `${repositoryUrl(source)}/blob/${encodeURIComponent(revision)}/${encodePath(source.path)}`;
}

export function githubFolderUrl(source: GitHubAssetSource) {
    const folder = source.path.slice(0, Math.max(0, source.path.lastIndexOf('/')));
    return `${repositoryUrl(source)}/tree/${encodeURIComponent(source.commitSha)}${folder ? '/' + encodePath(folder) : ''}`;
}

export function sameGitHubFile(a: GitHubFile, b?: GitHubFile) {
    return !!b && a.owner.toLowerCase() === b.owner.toLowerCase() &&
        a.repo.toLowerCase() === b.repo.toLowerCase() && a.ref === b.ref && a.path === b.path;
}

function parseFileUrl(link: string, kind: GitHubAssetKind) {
    let url: URL;
    try {
        url = new URL(link.trim());
    } catch {
        throw new Error('请输入完整的 GitHub 文件链接。');
    }
    if (url.origin !== github || url.username || url.password) {
        throw new Error('请输入 github.com 上的公开文件链接。');
    }
    let decodedPath: string[];
    try {
        decodedPath = url.pathname.slice(1).split('/').map(decodeURIComponent);
    } catch {
        throw new Error('GitHub 链接包含无效的路径编码。');
    }
    const [owner, repo, view, ...segments] = decodedPath;
    if (!/^[a-z0-9-]+$/i.test(owner) || !repo || !/^[\w.-]+$/.test(repo) ||
        view !== 'blob' || segments.length < 2 ||
        segments.some(segment => !segment || /[\\\x00-\x1f\x7f]/.test(segment) ||
            segment.split('/').some(part => !part || part === '.' || part === '..'))) {
        throw new Error('请粘贴从 GitHub 文件页面复制的链接。');
    }
    const filename = segments[segments.length - 1];
    if (kind === 'prompt' ? !/\.(md|org)$/i.test(filename) : filename !== 'SKILL.md') {
        throw new Error(kind === 'prompt' ? '提示词文件须为 .md 或 .org。' : '请选择技能目录中的 SKILL.md。');
    }
    const explicitRef = segments[0].includes('/') || shaPattern.test(segments[0]);
    return { owner, repo, segments, explicitRef };
}

async function getJson(url: string, signal: AbortSignal, fresh = false): Promise<unknown> {
    const response = await fetch(url, {
        signal,
        credentials: 'omit',
        headers: { Accept: 'application/vnd.github+json' },
        cache: fresh ? 'no-cache' : 'default',
    });
    if (response.status === 404 || response.status === 422) return null;
    if (response.status === 403 || response.status === 429) {
        throw new Error('GitHub 限制了当前请求，请稍后重试。');
    }
    if (!response.ok) throw new Error(`GitHub 读取失败（HTTP ${response.status}）。`);
    return response.json();
}

function splitMetadata(raw: string, isOrg: boolean) {
    const metadata: Record<string, unknown> = {};
    if (isOrg) {
        const preamble = raw.match(/^\uFEFF?(?:(?:[ \t]*|[ \t]*#(?:[ +].*)?)(?:\r?\n|$))+/)?.[0] ?? '';
        const remaining = preamble.replace(/^\uFEFF/, '').replace(/^[ \t]*#\+(title|description|category|filetags):[ \t]*(.*)(?:\r?\n|$)/gim,
            (_, key: string, value: string) => {
                metadata[key.toLowerCase()] = value;
                return '';
            });
        return { metadata, content: Object.keys(metadata).length ? (remaining + raw.slice(preamble.length)).replace(/^(?:[ \t]*\r?\n)+/, '') : raw };
    }

    const block = raw.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
    if (block) {
        try {
            const fields = load(block[1], { schema: JSON_SCHEMA });
            if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
                return {
                    metadata: fields as Record<string, unknown>,
                    content: raw.slice(block[0].length).replace(/^(?:[ \t]*\r?\n)+/, ''),
                };
            }
        } catch {
            // Keep malformed front matter in the original text.
        }
    }
    return { metadata, content: raw };
}

function textField(value: unknown) {
    return typeof value === 'string' ? value.trim() : '';
}

function tagNames(value: unknown) {
    const items = Array.isArray(value) ? value : typeof value === 'string'
        ? (value.trim().startsWith(':') ? value.split(':') : value.split(/[,，;；]/)) : [];
    const names = new Map<string, string>();
    for (const item of items) {
        const name = textField(item);
        if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    return [...names.values()];
}

function markdownTitle(tokens: Token[]) {
    return tokens.find((token): token is Tokens.Heading =>
        token.type === 'heading' && token.depth === 1)?.text.trim() ?? '';
}

function parseDocument(raw: string, path: string, kind: GitHubAssetKind) {
    const filename = path.split('/').at(-1) ?? '';
    const isOrg = /\.org$/i.test(filename);
    const { metadata, content } = splitMetadata(raw, isOrg);
    const tokens = isOrg ? [] : Lexer.lex(content);
    const heading = markdownTitle(tokens);
    const purposeIndex = tokens.findIndex(token => token.type === 'heading' && /^(用途|简介|摘要|purpose|overview)$/i.test(token.text.trim()));
    const firstPurpose = tokens.slice(purposeIndex + 1).find(token => token.type !== 'space');
    const purpose = purposeIndex !== -1 && firstPurpose?.type === 'paragraph' ? firstPurpose.text.trim() : '';
    const description = textField(metadata.description) || (kind === 'prompt' ? purpose : '');
    const category = textField(metadata.category);
    const tags = tagNames(metadata.tags ?? metadata.filetags);
    const declaredTitle = kind === 'skill'
        ? textField(metadata.name) || textField(metadata.title)
        : textField(metadata.title) || textField(metadata.name);
    const fallback = kind === 'skill' ? path.split('/').at(-2) || 'SKILL' : filename.replace(/\.(md|org)$/i, '');
    const sectionTitle = /^(用途|简介|摘要|正文|prompt|purpose|overview)$/i.test(heading);
    const title = declaredTitle || (sectionTitle ? '' : heading) || fallback;
    return { content, title, description, category, tags, hasMetadata: content !== raw || !!description || !!category || tags.length > 0 };
}

export function prepareGitHubAsset(asset: GitHubAsset, existing: ExistingGitHubAsset | undefined, kind: GitHubAssetKind) {
    if (!existing) return asset;
    const isOrg = /\.org$/i.test(asset.source.path);
    const local = splitMetadata(existing.content, isOrg);
    const previousFileTitle = existing.source.title ?? (kind === 'prompt'
        ? ((isOrg ? textField(local.metadata.title) : markdownTitle(Lexer.lex(existing.content))) ||
            asset.source.path.split('/').at(-1)?.replace(/\.(md|org)$/i, ''))
        : textField(local.metadata.name) || asset.source.path.split('/').at(-2) || 'SKILL');
    return {
        ...asset,
        title: existing.title === previousFileTitle ? asset.title : existing.title,
        description: existing.description || asset.description,
        content: existing.source.blobSha === asset.source.blobSha
            ? local.content
            : asset.content,
    };
}

export async function loadGitHubAsset(link: string, kind: GitHubAssetKind, signal: AbortSignal): Promise<GitHubAsset> {
    const { owner, repo, segments, explicitRef } = parseFileUrl(link, kind);
    const repoApi = `${api}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    // GitHub file URLs may include a branch with slashes or a commit permalink.
    for (let split = 1; split < (explicitRef ? 2 : segments.length); split++) {
        const ref = segments.slice(0, split).join('/');
        const path = segments.slice(split).join('/');
        const commits = shaPattern.test(ref)
            ? [{ sha: ref }]
            : await getJson(`${repoApi}/commits?${new URLSearchParams({ sha: ref, per_page: '1' })}`, signal, true);
        const commitSha = Array.isArray(commits) ? commits[0]?.sha : undefined;
        if (typeof commitSha !== 'string' || !shaPattern.test(commitSha)) continue;

        const file = await getJson(`${repoApi}/contents/${encodePath(path)}?ref=${commitSha}`, signal) as {
            type?: string; sha?: string; size?: number; content?: string; encoding?: string;
        } | null;
        if (!file || file.type !== 'file') continue;
        if (typeof file.size !== 'number' || file.size > maxFileSize) {
            throw new Error('文件超过 256 KB，无法导入。');
        }
        if (file.encoding !== 'base64' || typeof file.content !== 'string' ||
            typeof file.sha !== 'string' || !shaPattern.test(file.sha)) {
            throw new Error('GitHub 未返回可导入的文件正文。');
        }
        const bytes = Uint8Array.from(atob(file.content), char => char.charCodeAt(0));
        const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        const parsed = parseDocument(content, path, kind);
        if (!parsed.content.trim()) throw new Error('文件正文为空。');
        return {
            ...parsed,
            source: {
                owner, repo, ref, path, commitSha, blobSha: file.sha,
                title: parsed.title, category: parsed.category || undefined, metadataParsed: true,
            },
        };
    }
    throw new Error('未找到公开文件，请检查仓库、分支和文件路径。');
}
