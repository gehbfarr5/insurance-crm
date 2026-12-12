// Build the 1.8.2 UI in isolation. Only its entry document and hashed assets
// enter the release. Both UIs use relative API paths under the same mount.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const base = 'f5a8916bafc0e8fa469d9866c17a98905cd7d0a4';
const web = join(root, 'packages/web');
const staged = process.argv[3] ? resolve(process.argv[3]) : join(web, 'classic-dist');
const archivedSource = join(web, 'classic-source.tar');
const marker = '<meta name="crm-workspace" content="classic-1.8.2">';
const run = (cwd, cmd, ...args) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });

function prepare(tmp) {
  if (existsSync(staged)) throw new Error('Use a fresh output directory for the classic workspace');
  const archive = existsSync(archivedSource) ? archivedSource : join(tmp, 'base.tar');
  if (archive !== archivedSource) run(root, 'git', 'archive', '--format=tar', '--output=' + archive, base);
  run(tmp, 'tar', '-xf', archive);
  if (JSON.parse(readFileSync(join(tmp, 'package.json'), 'utf8')).version !== '1.8.2') {
    throw new Error('Expected the CRM 1.8.2 source archive');
  }
  const dir = join(tmp, 'packages/web');

  // Keep the phone numbers as text. Only the 2.0 UI rechecks both contact
  // restrictions and changed numbers immediately before opening the dialer.
  for (const name of ['CustomerDrawer', 'DeskTable']) {
    const file = join(dir, 'src/components', name + '.tsx');
    const original = readFileSync(file, 'utf8');
    const number = '<span className="tnum inline-flex items-center gap-1.5 whitespace-nowrap" title="请返回 2.0 核对号码后拨号">' +
      '<Phone className="size-3.5 shrink-0" aria-hidden="true" />{customer.primary_phone}</span>';
    const src = original.replace(/<a\s+href=\{.tel:[\s\S]*?<\/a>/, number)
      .replace('  onDial,', '  onDial: _onDial,')
      .replace('  compact = false,', '  compact: _compact = false,')
      .replace('>拨号</th>', '>手机</th>');
    if (!src.includes(number) || src.includes('tel:')) throw new Error('Classic dial link not removed');
    writeFileSync(file, src);
  }

  // 1.8.2 stored single objects under the keys now used by 2.0 queues.
  // Namespace the older drafts in the archive so switching cannot overwrite them.
  for (const path of ['src/App.tsx', 'src/components/CallRecorder.tsx', 'src/components/IntakePanel.tsx', 'src/lib/desk-filters.ts']) {
    const file = join(dir, path);
    let src = readFileSync(file, 'utf8')
      .replaceAll('crm.v1.pendingCall', 'crm.classic.pendingCall')
      .replaceAll('crm.v1.composer', 'crm.classic.composer')
      .replaceAll('crm.v1.intake', 'crm.classic.intake')
      .replaceAll('crm_desk_filters_v1', 'crm_desk_filters_classic');
    if (path === 'src/App.tsx') {
      const back = `<a className="crm-control whitespace-nowrap" href="./" onClick={event => {
        if ((call || todayQuery.text.trim() || sessionStorage.getItem('crm.classic.composer')) &&
            !window.confirm('经典版草稿和待补录只能在经典版继续处理。仍要返回 2.0 吗？')) event.preventDefault();
      }}>返回 2.0</a>`;
      src = src.replace('<div className="crm-bar-tools">', '$&' + back)
        .replace('<div className="crm-actions flex-wrap">', '$&' + back)
        .replace('</form>', back + '</form>')
        .replace('</header>', '$&<div className="crm-offline-notice text-xs">经典版已停用直拨。外呼、待补录和多场答复请返回 2.0 处理。</div>')
        .replace('onClick={() => clearBearerToken()}', `onClick={() => {
          const unsaved = call || todayQuery.text.trim() || ['crm.classic.composer','crm.v1.pendingCall','crm.v1.composer','crm.v2.task-drafts']
            .some(key => sessionStorage.getItem(key));
          if (!unsaved || window.confirm('退出登录会清除两个版本的草稿和待补录。确定退出？')) clearBearerToken();
        }}`)
        .replace('sessionStorage.removeItem(callStorageKey);', `$&
      for (const key of ['crm.v1.pendingCall','crm.v1.intake','crm.v1.composer','crm.v2.task-drafts',
          'crm.v2.lastDesk','crm.v2.deskAnchor','crm.v2.views','crm.v2.progress']) sessionStorage.removeItem(key);
      for (const key of ['crm_desk_filters_classic','crm_desk_filters_v1','crm.v2.views']) localStorage.removeItem(key);`);
      if (src.split(back).length !== 4) throw new Error('Missing classic return link');
    }
    writeFileSync(file, src);
  }
  // The pinned release uses the same lockfile. Copy matching pnpm links into
  // the isolated build, without resolving shared code against the current tree.
  const deps = ['node_modules', 'packages/web/node_modules', 'packages/shared/node_modules'];
  if (deps.every(path => existsSync(join(root, path))) &&
      readFileSync(join(tmp, 'pnpm-lock.yaml')).equals(readFileSync(join(root, 'pnpm-lock.yaml')))) {
    for (const path of deps) cpSync(join(root, path), join(tmp, path), {recursive: true, verbatimSymlinks: true});
  } else {
    run(tmp, 'pnpm', 'install', '--frozen-lockfile');
  }
  const tsc = join(tmp, 'node_modules/typescript/bin/tsc');
  run(join(tmp, 'packages/shared'), process.execPath, tsc, '-p', 'tsconfig.json');
  run(dir, process.execPath, tsc, '-p', 'tsconfig.json', '--noEmit');
  run(dir, process.execPath, join(dir, 'node_modules/vite/bin/vite.js'), 'build');
  const html = readFileSync(join(dir, 'dist/index.html'), 'utf8')
    .replace('<head>', '<head><meta name="format-detection" content="telephone=no">')
    .replace('<title>CRM</title>', marker + '\n  <title>CRM · 经典版 1.8.2</title>');
  if (!html.includes(marker)) throw new Error('Missing classic document marker');
  mkdirSync(staged, {recursive: true});
  cpSync(join(dir, 'dist/assets'), join(staged, 'assets'), {recursive: true});
  writeFileSync(join(staged, 'index.html'), html);
  console.log('Prepared CRM 1.8.2 at', staged);
}

function merge() {
  if (!existsSync(staged)) {
    if (process.env.CRM_CLASSIC_REQUIRED === 'true') throw new Error('Missing packages/web/classic-dist');
    console.log('No classic workspace supplied, keeping the 2.0 workspace only.');
    return;
  }
  const out = process.argv[4] ? resolve(process.argv[4]) : join(web, 'dist');
  const html = readFileSync(join(staged, 'index.html'), 'utf8');
  if (!html.includes(marker) || !existsSync(join(out, 'index.html'))) throw new Error('Invalid workspace inputs');
  const assets = readdirSync(join(staged, 'assets'), {withFileTypes: true});
  const refs = [...html.matchAll(/(?:src|href)="\.\/assets\/([^"]+)"/g)].map(m => m[1]);
  if (!refs.some(name => name.endsWith('.js')) || !refs.every(name => assets.some(a => a.name === name))) {
    throw new Error('Missing classic entry assets');
  }
  for (const item of assets) {
    if (!item.isFile()) throw new Error('Expected a regular classic asset');
    const src = join(staged, 'assets', item.name);
    const dst = join(out, 'assets', item.name);
    if (item.name.endsWith('.js') && /href:\s*["'`]tel:/.test(readFileSync(src, 'utf8'))) {
      throw new Error('Unexpected classic direct dial action');
    }
    if (existsSync(dst)) {
      if (!readFileSync(src).equals(readFileSync(dst))) throw new Error('Asset collision: ' + item.name);
    } else cpSync(src, dst);
  }
  // Publish the link target last. Never replace the current offline shell.
  writeFileSync(join(out, 'classic.html'), html);
  console.log('Merged classic.html with', assets.length, 'assets');
}

const autoPrepare = process.argv[2] === 'merge' && !process.argv[3] && !existsSync(staged) && existsSync(archivedSource);
if (process.argv[2] === 'prepare' || autoPrepare) {
  const tmp = mkdtempSync('/tmp/crm-classic-build-');
  try { prepare(tmp); } finally { rmSync(tmp, {recursive:true, force:true}); }
}
if (process.argv[2] === 'merge') merge();
else if (process.argv[2] !== 'prepare') throw new Error('Usage: node scripts/classic-web.mjs prepare [stage] | merge [stage] [web-dist]');
