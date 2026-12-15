#!/usr/bin/env node
/**
 * scripts/release.mjs —— 版本号计算 + CHANGELOG 生成 + Release notes 产出。
 *
 * 零依赖、ESM、Node 18+。由 `.github/workflows/release.yml` 调用，也可以本地跑：
 *
 *   node scripts/release.mjs --dry-run                                  # 只打印，不写任何文件、不碰 git
 *   node scripts/release.mjs --notes-file "$RUNNER_TEMP/release-notes.md"  # 真正落盘
 *
 * 规则（与 docs/releasing.md 一致）：
 *   1. 上一个版本号从 CHANGELOG.md 最上面的 `## [x.y.z]` 段取（不用 `git describe`）——
 *      本分支是上游 fork，本地/远端都存在上游的 v2.x tag，用 `git describe` 或 `v*`
 *      通配会拿到上游版本号。CHANGELOG 是离线、确定、且天然只含本分支版本的来源。
 *   2. 若 `v<上一个版本>` 这个 tag 不存在 → 处于 bootstrap（首次发布）：不 bump，
 *      直接用当前版本发布，CHANGELOG 段落用已手写好的那一段。
 *   3. 否则按 conventional commits 计算 `prevTag..HEAD` 的提交：
 *        BREAKING CHANGE（footer）或 `feat!:` 之类 → major
 *        含 `feat` → minor
 *        其余 → patch
 *      区间内只有 `chore(release):` / `Merge ...` 提交 → release=false（不发布）。
 *
 * 机器可读输出写到 `$GITHUB_OUTPUT`（不存在则只打印）：
 *   release=true|false   本次是否要发布
 *   bump=true|false      版本号是否变化（决定要不要提交 package.json / CHANGELOG.md）
 *   version=1.0.1        本次版本号（不带 v）
 *   tag=v1.0.1           本次 tag
 *   prev_tag=v1.0.0      上一个 tag（bootstrap 时为空）
 *   notes_file=<path>    release notes 文件路径（未传 --notes-file 时为空）
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_JSON_PATH = resolve(REPO_ROOT, 'package.json');
const PACKAGE_LOCK_PATH = resolve(REPO_ROOT, 'package-lock.json');
const CHANGELOG_PATH = resolve(REPO_ROOT, 'CHANGELOG.md');

/** Release 页面里的仓库地址（写对比链接用）。 */
const REPO_SLUG = 'jeffrey-zhang/LibreTV';

/**
 * GHCR 镜像名。registry 要求全小写（docker-publish 里用 `${GITHUB_REPOSITORY,,}` 转小写），
 * 所以这里不能直接复用 REPO_SLUG。
 */
const GHCR_IMAGE = 'ghcr.io/jeffrey-zhang/libretv';

/** git log 输出用的分隔符：字段用 0x1f，记录用 0x1e，避免 body 里的换行打乱解析。 */
const FIELD_SEP = '\u001f';
const RECORD_SEP = '\u001e';

/** conventional commit 解析：type(scope)!: subject。 */
const CONVENTIONAL_RE = /^(?<type>[A-Za-z]+)(?:\((?<scope>[^()]*)\))?(?<breaking>!)?:\s*(?<subject>.+)$/;

/** 分组顺序（与 docs/releasing.md、CHANGELOG.md 的既有段落一致）。 */
const GROUPS = [
  { key: 'feat', title: '新功能', types: ['feat'] },
  { key: 'fix', title: '修复', types: ['fix'] },
  { key: 'perf', title: '性能', types: ['perf'] },
  { key: 'refactor', title: '重构', types: ['refactor'] },
  { key: 'docs', title: '文档', types: ['docs'] },
  { key: 'test', title: '测试', types: ['test'] },
  { key: 'build', title: '构建与 CI', types: ['build', 'ci'] },
  { key: 'other', title: '其他', types: [] }, // 兜底：其余类型与不符合规范的提交
];

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const flags = {
  dryRun: argv.includes('--dry-run') || argv.includes('-n'),
  help: argv.includes('--help') || argv.includes('-h'),
  notesFile: '',
};

{
  const idx = argv.indexOf('--notes-file');
  if (idx !== -1) {
    const value = argv[idx + 1];
    if (!value || value.startsWith('--')) {
      console.error('::error::--notes-file 需要一个路径参数');
      process.exit(1);
    }
    flags.notesFile = resolve(process.cwd(), value);
  }
}

if (flags.help) {
  console.log('用法: node scripts/release.mjs [--dry-run] [--notes-file <path>]');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 执行 git 命令并返回 stdout（失败时抛出，由调用方决定是否忽略）。 */
function git(args) {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** tag 是否已存在（本地 refs 即可；CI 里 checkout 用 fetch-depth: 0 会带上 tag）。 */
function tagExists(tag) {
  try {
    git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
    return true;
  } catch {
    return false;
  }
}

/** 读 JSON 文件，失败时抛出可读错误。 */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    console.error(`::error::无法解析 ${path}：${error.message}`);
    process.exit(1);
  }
}

/** 按 2 空格缩进写回 JSON，并保证末尾恰好一个换行（与 npm 生成的格式一致）。 */
function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** 把 `x.y.z` 解析成三段数字；非法时抛出。 */
function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version).trim());
  if (!match) {
    throw new Error(`版本号不合法：${version}（本流程不支持预发布号，请写成 x.y.z）`);
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** 按 bump 类型把版本号升一级。 */
function bumpVersion(version, kind) {
  const { major, minor, patch } = parseVersion(version);
  if (kind === 'major') return `${major + 1}.0.0`;
  if (kind === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** 取 YYYY-MM-DD（UTC，与 GitHub Actions runner 一致）。 */
function today() {
  return new Date().toISOString().slice(0, 10);
}

/** 往 $GITHUB_OUTPUT 追加一行（本地运行时该变量不存在，只打印）。 */
function setOutput(key, value) {
  const safe = String(value ?? '').replace(/\r?\n/g, ' ');
  const target = process.env.GITHUB_OUTPUT;
  if (target) {
    // 用 heredoc 形式，避免值里出现 `=` 或多行时被截断
    writeFileSync(target, `${key}<<__RELEASE_EOF__\n${String(value ?? '')}\n__RELEASE_EOF__\n`, {
      flag: 'a',
    });
  }
  console.log(`[output] ${key}=${safe}`);
}

// ---------------------------------------------------------------------------
// 提交解析
// ---------------------------------------------------------------------------

/**
 * 读取 prevTag..HEAD 的提交（prevTag 为空则取全部可达提交）。
 * 返回 `[{ hash, shortHash, subject, body }]`，已剔除 `chore(release):` 与 `Merge ...`。
 * 只走第一父提交链（`--first-parent`），被合并进来的侧分支（例如每天自动同步的上游）不计入。
 */
function readCommits(prevTag) {
  const range = prevTag ? `${prevTag}..HEAD` : 'HEAD';
  const raw = git([
    'log',
    // --first-parent：只沿主干的第一父提交链走，**不展开被合并进来的侧分支**。
    // 必须加：每天 sync-upstream.yml 用 merge-upstream API 把上游合进来，上游的新提交正是
    // 「不在 prevTag 里、但被合并进 HEAD」的形态；不排除的话，上游一个 `feat!:` 就会把本分支
    // 从 1.x 顶到 2.0.0（独立版本线的意义就没了），上游提交标题也会被塞进本分支 CHANGELOG。
    '--first-parent',
    `--format=%H${FIELD_SEP}%s${FIELD_SEP}%b${RECORD_SEP}`,
    range,
  ]);

  const commits = [];
  for (const record of raw.split(RECORD_SEP)) {
    const trimmed = record.replace(/^\r?\n/, '');
    if (!trimmed.trim()) continue;

    const [hash = '', subject = '', body = ''] = trimmed.split(FIELD_SEP);
    const cleanSubject = subject.trim();
    if (!cleanSubject) continue;

    // 自己触发的发布提交不算改动；合并提交（含 upstream 合并）也不算
    if (/^chore\(release\):/i.test(cleanSubject)) continue;
    if (/^Merge\s/.test(cleanSubject)) continue;

    commits.push({
      hash: hash.trim(),
      shortHash: hash.trim().slice(0, 7),
      subject: cleanSubject,
      body: body.trim(),
    });
  }
  return commits;
}

/**
 * 把一条提交归类：返回 `{ groupKey, scope, subject, breaking }`。
 * 不符合 conventional commits 的提交归到 other，标题原样保留。
 */
function classify(commit) {
  const match = CONVENTIONAL_RE.exec(commit.subject);
  if (!match || !match.groups) {
    return { groupKey: 'other', scope: '', subject: commit.subject, breaking: false };
  }

  const type = match.groups.type.toLowerCase();
  const scope = (match.groups.scope || '').trim();
  const subject = match.groups.subject.trim();
  const breaking =
    Boolean(match.groups.breaking) || /BREAKING[ -]CHANGE:/i.test(commit.body);

  const group = GROUPS.find((item) => item.types.includes(type));
  return { groupKey: group ? group.key : 'other', scope, subject, breaking };
}

/** 生成一条 CHANGELOG 列表项：`- **scope**: 标题 (短 sha)`。 */
function formatEntry(commit, parsed) {
  const prefix = parsed.scope ? `**${parsed.scope}**: ` : '';
  return `- ${prefix}${parsed.subject} (${commit.shortHash})`;
}

/** 从 body 里摘出 BREAKING CHANGE 的说明文字（没有则返回空串）。 */
function breakingNote(body) {
  const match = /BREAKING[ -]CHANGE:\s*([\s\S]*)$/i.exec(body);
  return match ? match[1].trim().replace(/\s*\n\s*/g, ' ') : '';
}

// ---------------------------------------------------------------------------
// CHANGELOG 段落
// ---------------------------------------------------------------------------

/**
 * 生成一个版本的 CHANGELOG 段落。
 *
 * @param {{ version: string, date: string, commits: Array, prevTag: string }} options
 * @returns {{ section: string, bump: 'major'|'minor'|'patch'|'none' }}
 */
function buildSection({ version, date, commits, prevTag }) {
  const grouped = new Map(GROUPS.map((group) => [group.key, []]));
  const breakingEntries = [];
  let hasBreaking = false;
  let hasFeat = false;

  for (const commit of commits) {
    const parsed = classify(commit);
    const entry = formatEntry(commit, parsed);

    if (parsed.groupKey === 'feat') hasFeat = true;

    // 破坏性变更单独成节（带说明），类型分组里不再重复列一次
    if (parsed.breaking) {
      hasBreaking = true;
      const note = breakingNote(commit.body);
      breakingEntries.push(note ? `${entry} —— ${note}` : entry);
      continue;
    }

    grouped.get(parsed.groupKey).push(entry);
  }

  const bump = hasBreaking ? 'major' : hasFeat ? 'minor' : 'patch';

  const lines = [`## [${version}] - ${date}`, ''];

  if (breakingEntries.length > 0) {
    lines.push('### ⚠️ 破坏性变更', '', ...breakingEntries, '');
  }

  for (const group of GROUPS) {
    const entries = grouped.get(group.key);
    if (entries.length === 0) continue;
    lines.push(`### ${group.title}`, '', ...entries, '');
  }

  if (commits.length === 0) {
    lines.push('### 其他', '', '- 首个正式版本', '');
  }

  // 自包含的对比链接：不用文末的引用式链接块，前插时不必维护底部引用
  if (prevTag) {
    lines.push(
      `**完整对比**：[${prevTag}...v${version}](https://github.com/${REPO_SLUG}/compare/${prevTag}...v${version})`,
    );
  } else {
    lines.push(
      `**首个版本**：[v${version}](https://github.com/${REPO_SLUG}/releases/tag/v${version})`,
    );
  }

  return { section: lines.join('\n'), bump };
}

/** 从 CHANGELOG.md 里取出所有 `## [x.y.z]` 版本号（按文件顺序，最新的在最前）。 */
function changelogVersions(content) {
  const versions = [];
  const re = /^##\s+\[(\d+\.\d+\.\d+)\]/gm;
  let match = re.exec(content);
  while (match !== null) {
    versions.push(match[1]);
    match = re.exec(content);
  }
  return versions;
}

/** 把新段落前插到 `# 更新日志` 头部之后、旧段落之前。 */
function insertSection(existing, section) {
  const lines = existing.split('\n');
  const index = lines.findIndex((line) => line.startsWith('## '));

  if (index === -1) {
    return `${existing.trimEnd()}\n\n${section}\n`;
  }

  const head = lines.slice(0, index).join('\n').trimEnd();
  const tail = lines.slice(index).join('\n').trimEnd();
  return `${head}\n\n${section}\n\n${tail}\n`;
}

// ---------------------------------------------------------------------------
// Release notes（GitHub Release 正文）
// ---------------------------------------------------------------------------

/** 在 CHANGELOG 段落后面补上「获取方式 / 安装说明」。 */
function buildNotes(section, version) {
  const { major, minor } = parseVersion(version);
  return `${section}

---

## 获取方式

### Docker 镜像（多架构 \`linux/amd64\` / \`linux/arm64\`）

\`\`\`bash
docker pull ${GHCR_IMAGE}:${version}
docker pull ${GHCR_IMAGE}:${major}.${minor}
\`\`\`

> 镜像由 \`docker-publish\` 工作流在本 tag 上构建，刚发布时可能还要 5–10 分钟才可拉取。
> 首次发布后需确认 GHCR 上该 package 的可见性为 **Public**，否则匿名 \`docker pull\` 会 403。

### 免 Docker（下方附件，Node 18+）

\`\`\`bash
sha256sum -c SHA256SUMS
tar -xzf libretv-${version}-standalone.tar.gz -C libretv
cd libretv && PASSWORD=your-password PORT=8080 node server.js
\`\`\`

预构建包与 CPU 架构无关（x86_64 / arm64 / armv7），环境变量与 Docker 部署一致。

### TVBox 客户端（Android 电视 / 盒子）

附件里另有一份第三方开源客户端 **TVBoxOSC** 的 Java 版 APK：\`TVBox_q215613905_20261111-1518-java.apk\`（本 Release 附件之一）。
装好后把 \`http://<你的主机>:8080/api/tvbox/cms\` 填进「配置地址」即可；配了 \`TVBOX_TOKEN\` / \`PASSWORD\` 时用 \`?t=<口令>\`，详见 README 的 TVBox 客户端一节。

> 该客户端由 [TVBoxOSC](https://github.com/j4Uq/TVBoxOSC/releases) 维护，**非本仓库开发**，与本项目无隶属关系；安装与使用风险自负。

## 文档

- [README](https://github.com/${REPO_SLUG}#readme)：功能、部署与使用
- [CHANGELOG](https://github.com/${REPO_SLUG}/blob/main/CHANGELOG.md)：完整变更记录
- [docs/releasing.md](https://github.com/${REPO_SLUG}/blob/main/docs/releasing.md)：版本规则与发布流程
`;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function main() {
  const pkg = readJson(PACKAGE_JSON_PATH);
  const pkgVersion = String(pkg.version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(pkgVersion)) {
    console.error(
      `::error::package.json 的 version 必须是 x.y.z：${pkgVersion}（本流程不支持预发布号，请写成 x.y.z）`,
    );
    process.exit(1);
  }

  const changelogExists = existsSync(CHANGELOG_PATH);
  const changelogContent = changelogExists ? readFileSync(CHANGELOG_PATH, 'utf8') : '# 更新日志\n';
  const knownVersions = changelogVersions(changelogContent);

  // 上一个已发布版本：优先取 CHANGELOG 最上面那段（本分支版本线），否则退回 package.json
  const prevVersion = knownVersions[0] || pkgVersion;
  const prevTag = `v${prevVersion}`;
  const bootstrapping = !tagExists(prevTag);

  console.log(`[release] package.json 版本: ${pkgVersion}`);
  console.log(`[release] CHANGELOG 最新版本: ${knownVersions[0] || '(无)'}`);
  console.log(`[release] 上一个 tag: ${prevTag}（${bootstrapping ? '不存在 → bootstrap' : '已存在'}）`);

  // ---- bootstrap：首个版本，不 bump，CHANGELOG 用手写的那一段 ----
  if (bootstrapping) {
    const version = pkgVersion;
    const tag = `v${version}`;
    const hasSection = knownVersions.includes(version);
    let changelogNext = changelogContent;

    if (!hasSection) {
      console.log(`[release] CHANGELOG 里没有 ${version} 的段落，自动补一个最小段落`);
      const { section } = buildSection({
        version,
        date: today(),
        commits: [],
        prevTag: '',
      });
      changelogNext = insertSection(changelogContent, section);
    } else {
      console.log(`[release] CHANGELOG 已有 ${version} 的手写段落，保持不变`);
    }

    const section = extractSection(changelogNext, version) || `## [${version}] - ${today()}`;
    const notes = buildNotes(section, version);

    console.log(`[release] 结论: bootstrap 首次发布 → release=true bump=false version=${version}`);
    emit({ release: true, bump: false, version, tag, prevTag: '', notes });
    if (!flags.dryRun && changelogNext !== changelogContent) {
      writeFileSync(CHANGELOG_PATH, changelogNext, 'utf8');
    }
    return;
  }

  // ---- 正常发布：按 conventional commits 计算 bump ----
  const commits = readCommits(prevTag);
  console.log(`[release] ${prevTag}..HEAD 有效提交 ${commits.length} 条`);
  for (const commit of commits) {
    const parsed = classify(commit);
    console.log(
      `  - ${commit.shortHash} [${parsed.groupKey}${parsed.breaking ? '!' : ''}] ${parsed.subject}`,
    );
  }

  if (commits.length === 0) {
    console.log('[release] 区间内没有有效提交 → release=false（不发布）');
    emit({ release: false, bump: false, version: prevVersion, tag: prevTag, prevTag, notes: '' });
    return;
  }

  // 先试算 bump 类型，再算新版本号
  const probe = buildSection({ version: prevVersion, date: today(), commits, prevTag });
  const version = bumpVersion(prevVersion, probe.bump);
  const tag = `v${version}`;
  const { section } = buildSection({ version, date: today(), commits, prevTag });
  const notes = buildNotes(section, version);

  console.log(`[release] bump 类型: ${probe.bump} → ${prevVersion} → ${version}`);
  console.log('----- CHANGELOG 段落 -----');
  console.log(section);
  console.log('--------------------------');

  if (pkgVersion !== prevVersion) {
    console.log(
      `[release] ::warning::package.json 的版本（${pkgVersion}）与上一个已发布版本（${prevVersion}）不一致，以 ${prevVersion} 为基准计算`,
    );
  }

  emit({ release: true, bump: true, version, tag, prevTag, notes });

  if (flags.dryRun) {
    console.log('[release] --dry-run：不写任何文件、不碰 git');
    return;
  }

  // 1) package.json：只改 version，其余字段与顺序保持原样
  pkg.version = version;
  writeJson(PACKAGE_JSON_PATH, pkg);

  // 2) package-lock.json：同步根版本号（不改依赖，npm ci 行为不变）
  if (existsSync(PACKAGE_LOCK_PATH)) {
    const lock = readJson(PACKAGE_LOCK_PATH);
    lock.version = version;
    if (lock.packages && lock.packages['']) {
      lock.packages[''].version = version;
    }
    writeJson(PACKAGE_LOCK_PATH, lock);
  }

  // 3) CHANGELOG.md：新段落前插
  writeFileSync(CHANGELOG_PATH, insertSection(changelogContent, section), 'utf8');

  console.log(`[release] 已写入 package.json / package-lock.json / CHANGELOG.md（${version}）`);
}

/** 从 CHANGELOG 内容里取出指定版本的整段（到下一个 `## ` 之前）。 */
function extractSection(content, version) {
  const lines = content.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start === -1) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('## ')) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n').trimEnd();
}

/** 统一输出：$GITHUB_OUTPUT + 可选的 notes 文件。 */
function emit({ release, bump, version, tag, prevTag, notes }) {
  let notesPath = '';
  if (flags.notesFile && notes) {
    mkdirSync(dirname(flags.notesFile), { recursive: true });
    if (flags.dryRun) {
      console.log(`[release] --dry-run：不写 notes 文件（本应写到 ${flags.notesFile}）`);
      console.log('----- release notes -----');
      console.log(notes);
      console.log('-------------------------');
    } else {
      writeFileSync(flags.notesFile, notes, 'utf8');
      notesPath = flags.notesFile;
      console.log(`[release] release notes 已写到 ${notesPath}`);
    }
  } else if (flags.notesFile && !notes) {
    console.log('[release] 无需发布，不写 notes 文件');
  }

  setOutput('release', String(Boolean(release)));
  setOutput('bump', String(Boolean(bump)));
  setOutput('version', version);
  setOutput('tag', tag);
  setOutput('prev_tag', prevTag || '');
  setOutput('notes_file', notesPath);
}

main();
