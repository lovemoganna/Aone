import { JSON_SCHEMA, load } from 'js-yaml';
import { Lexer, type Tokens } from 'marked';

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
};

export type GitHubAsset = {
    source: GitHubAssetSource;
    content: string;
    title: string;
    description: string;
};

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

function getMetadata(content: string, path: string, kind: GitHubAssetKind) {
    const filename = path.split('/').pop()!;
    if (kind === 'prompt') {
        const heading = /\.org$/i.test(filename)
            ? content.match(/^#\+title:[^\S\r\n]*(.+)$/im)?.[1]
            : Lexer.lex(content).find((token): token is Tokens.Heading =>
                token.type === 'heading' && token.depth === 1)?.text;
        const title = heading?.trim() || filename.replace(/\.(md|org)$/i, '');
        return { title, description: '' };
    }
    const frontmatter = content.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)?.[1];
    const fields = frontmatter ? load(frontmatter, { schema: JSON_SCHEMA }) : null;
    const metadata = fields && typeof fields === 'object' ? fields as Record<string, unknown> : {};
    const name = typeof metadata.name === 'string' ? metadata.name.trim() : '';
    const description = typeof metadata.description === 'string' ? metadata.description.trim() : '';
    return { title: name || path.split('/').at(-2) || 'SKILL', description };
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
        if (!content.trim()) throw new Error('文件正文为空。');
        return {
            source: { owner, repo, ref, path, commitSha, blobSha: file.sha },
            content,
            ...getMetadata(content, path, kind),
        };
    }
    throw new Error('未找到公开文件，请检查仓库、分支和文件路径。');
}
