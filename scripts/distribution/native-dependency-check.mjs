/** Run only from a manifest-verified candidate with the pinned Node runtime. */
import { createRequire } from 'node:module';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const source = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const modules = join(source, 'node_modules');
const modulesInfo = lstatSync(modules);
const rejectOrigin = () => { throw Error('候选依赖来源越界；未通过原生依赖检查'); };
if (!modulesInfo.isDirectory() || modulesInfo.isSymbolicLink() || realpathSync(modules) !== modules) rejectOrigin();
const insideModules = path => {
  const name = relative(modules, path);
  return name && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name);
};
function localFile(path) {
  const actual = realpathSync(path);
  if (!insideModules(path) || !insideModules(actual)) rejectOrigin();
  return actual;
}
// Resolve every direct dependency and version receipt before executing package
// code. sharp does not export package.json, so bind its candidate-local file.
const sharpEntry = localFile(require.resolve('sharp'));
const multipartEntry = localFile(require.resolve('@fastify/multipart'));
const sharpJson = localFile(require.resolve(join(modules, 'sharp/package.json')));
const multipartJson = localFile(require.resolve('@fastify/multipart/package.json'));
const sharpPackageVersion = JSON.parse(readFileSync(sharpJson, 'utf8')).version;
const multipartVersion = JSON.parse(readFileSync(multipartJson, 'utf8')).version;
if (sharpPackageVersion !== '0.35.5' || multipartVersion !== '10.1.2') throw Error('附件依赖版本未通过核对');

const sharp = require(sharpEntry);
const multipart = require(multipartEntry);
function loadedDependencies() {
  let nativeLoaded = false;
  // This plain Node child loads only these packages. Check all actual CJS/JSON
  // and native entries, including transitive or lazily loaded ancestor packages.
  for (const module of Object.values(require.cache)) {
    const path = localFile(module.filename);
    if (path.endsWith('.node')) nativeLoaded = true;
  }
  return nativeLoaded;
}
loadedDependencies();
const sharpVersion = sharp.versions.sharp;
if (sharpVersion !== '0.35.5' || multipartVersion !== '10.1.2' || typeof multipart !== 'function') {
  throw Error('附件依赖版本未通过核对');
}
// Fixed complete PNG, 2 x 2 RGB pixels. Decode actual encoded input, so loading
// a module or generating raw pixels alone cannot stand in for native support.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWNQSFigkLCAAUIBAB2OBIGDwcbOAAAAAElFTkSuQmCC', 'base64');
const decoded = await sharp(png, { limitInputPixels: 4, failOn: 'warning' })
  .timeout({ seconds: 10 }).raw().toBuffer({ resolveWithObject: true });
if (decoded.info.width !== 2 || decoded.info.height !== 2 || decoded.info.channels !== 3 ||
    !decoded.data.equals(Buffer.from([32, 96, 160, 32, 96, 160, 32, 96, 160, 32, 96, 160]))) {
  throw Error('原生 PNG 解码未通过核对');
}
const webp = await sharp(decoded.data, { raw: { width: 2, height: 2, channels: 3 } })
  .webp({ lossless: true }).timeout({ seconds: 10 }).toBuffer();
const result = await sharp(webp, { limitInputPixels: 4, failOn: 'warning' })
  .timeout({ seconds: 10 }).raw().toBuffer({ resolveWithObject: true });
if (webp.subarray(0, 4).toString() !== 'RIFF' || webp.subarray(8, 12).toString() !== 'WEBP' ||
    result.info.width !== 2 || result.info.height !== 2 || result.info.channels !== 3 || !result.data.equals(decoded.data)) {
  throw Error('原生 WebP 编码与解码未通过核对');
}
if (!loadedDependencies()) throw Error('附件原生依赖未实际加载；未通过原生依赖检查');
console.log(JSON.stringify({ state: 'checked', check: 'png-webp-native', sharpVersion, multipartVersion }));
