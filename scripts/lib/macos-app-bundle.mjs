/**
 * macOS 本地启动用的 24hours.app。
 *
 * 菜单栏的应用名、程序坞和 Cmd+Tab 里的名字取自所运行程序包的 Info.plist（CFBundleName），
 * 代码里改不了。npm 里的 Electron.app 写的是 “Electron”，所以本地启动要换一个程序包：
 * 把它克隆一份（APFS 写时复制，几乎不占空间），改名称、标识和图标，再从这份启动。
 *
 * npm 的 Electron 是临时签名，Info.plist 不在签名范围内（codesign 显示 Info.plist=not bound），
 * 改它不破坏签名；可执行文件不动，钥匙串里 safeStorage 的授权也照旧。
 * 名称和标识取自 electron-builder.yml，与打包出来的应用一致；标识加 .dev，免得和装着的正式版混在一起。
 * 其他平台不需要：返回 null，照旧用 node_modules 里的 Electron。
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

/** electron-builder.yml 里顶层的 productName 与 appId（只认这两行，不引入 YAML 解析库）。 */
function readBuilderIdentity(rootDir) {
  const text = readFileSync(join(rootDir, 'electron-builder.yml'), 'utf8');
  const field = (key) => text.match(new RegExp(`^${key}:\\s*['"]?([^'"\\n]+?)['"]?\\s*$`, 'm'))?.[1];
  const productName = field('productName');
  const appId = field('appId');
  if (!productName || !appId) throw new Error('electron-builder.yml 缺少 productName 或 appId');
  return { productName, appId };
}

/** 从 build/icon.png 生成 .icns（sips 缩放出各档尺寸，iconutil 打包）。 */
function buildIcns(pngPath, outPath) {
  const work = mkdtempSync(join(dirname(outPath), 'iconset-'));
  const iconset = join(work, 'app.iconset');
  mkdirSync(iconset);
  try {
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const px = size * scale;
        const name = scale === 1 ? `icon_${size}x${size}.png` : `icon_${size}x${size}@2x.png`;
        execFileSync('sips', ['-z', String(px), String(px), pngPath, '--out', join(iconset, name)], { stdio: 'ignore' });
      }
    }
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', outPath], { stdio: 'ignore' });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * 确保 packages/electron/node_modules/.cache/24hours-app/ 下有改好名的程序包，返回其中 Electron 可执行文件的路径。
 * Electron 版本、图标或名称变了才重建。非 macOS 返回 null。
 */
export function ensureMacAppBundle(rootDir) {
  if (process.platform !== 'darwin') return null;

  const electronDir = join(rootDir, 'packages', 'electron');
  const requireFromElectron = createRequire(join(electronDir, 'package.json'));
  // electron 包的默认导出就是可执行文件路径：…/dist/Electron.app/Contents/MacOS/Electron
  const sourceExe = requireFromElectron('electron');
  const sourceApp = dirname(dirname(dirname(sourceExe)));
  const electronVersion = JSON.parse(readFileSync(requireFromElectron.resolve('electron/package.json'), 'utf8')).version;
  const iconPath = join(rootDir, 'build', 'icon.png');
  const { productName, appId } = readBuilderIdentity(rootDir);
  const bundleId = `${appId}.dev`;

  const cacheDir = join(electronDir, 'node_modules', '.cache', '24hours-app');
  const app = join(cacheDir, `${productName}.app`);
  const exe = join(app, 'Contents', 'MacOS', 'Electron');
  const stampPath = join(cacheDir, 'stamp.json');
  const stamp = JSON.stringify({
    electronVersion,
    sourceApp,
    productName,
    bundleId,
    iconMtimeMs: existsSync(iconPath) ? statSync(iconPath).mtimeMs : 0,
  });
  if (existsSync(exe) && existsSync(stampPath) && readFileSync(stampPath, 'utf8') === stamp) return exe;

  rmSync(cacheDir, { recursive: true, force: true });
  mkdirSync(cacheDir, { recursive: true });
  try {
    // APFS 上 cp -c 是写时复制的克隆，改 Info.plist 不会动到 pnpm 仓库里的原文件
    execFileSync('cp', ['-cR', sourceApp, app], { stdio: 'ignore' });
  } catch {
    rmSync(app, { recursive: true, force: true });
    cpSync(sourceApp, app, { recursive: true, verbatimSymlinks: true });
  }

  const plist = join(app, 'Contents', 'Info.plist');
  for (const [key, value] of [
    ['CFBundleName', productName],
    ['CFBundleDisplayName', productName],
    ['CFBundleIdentifier', bundleId],
  ]) {
    execFileSync('plutil', ['-replace', key, '-string', value, plist]);
  }
  if (existsSync(iconPath)) {
    const iconFile = execFileSync('plutil', ['-extract', 'CFBundleIconFile', 'raw', plist], { encoding: 'utf8' }).trim();
    buildIcns(iconPath, join(app, 'Contents', 'Resources', iconFile.endsWith('.icns') ? iconFile : `${iconFile}.icns`));
  }
  // 让 LaunchServices 重新读这份程序包的名称和图标
  if (existsSync(LSREGISTER)) {
    try {
      execFileSync(LSREGISTER, ['-f', app], { stdio: 'ignore' });
    } catch {
      // 注册失败只影响程序坞第一次显示的图标，名称照样取自 Info.plist
    }
  }
  writeFileSync(stampPath, stamp);
  return exe;
}
