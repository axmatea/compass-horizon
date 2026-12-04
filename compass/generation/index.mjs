import {readFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {inspectImage,assetFilename,ASSET_LIMITS} from './image.mjs';
import {createHash} from 'node:crypto';
import {createApplicationManifest,refineApplicationManifest,validateApplicationManifest,validateApplicationRecord} from './manifest.mjs';
import {MOBILE_TEMPLATE,configuredMobileFiles,isNativeImage,mobileTemplateFiles} from './mobile/source.mjs';
import {encodeZip} from './zip.mjs';
export {createApplicationManifest,refineApplicationManifest,validateApplicationManifest,validateApplicationRecord};
const FILES = ['package.json','package-lock.json','README.md','Dockerfile','.gitignore','.dockerignore','server.mjs','lib/schema.mjs','public/index.html','public/client-core.js','public/app.js','public/styles.css','test/smoke.test.mjs'];
const CRM_FILES = ['package.json','package-lock.json','README.md','Dockerfile','.gitignore','.dockerignore','server.mjs','build.mjs','build-config.mjs','tsconfig.json','lib/schema.mjs','lib/records.mjs','lib/store.mjs','public/index.html','src/main.tsx','src/App.tsx','src/Dashboard.tsx','src/Editor.tsx','src/client.ts','src/presentation.ts','src/styles.css','src/types.ts','test/smoke.test.mjs'];
const CRM_TEMPLATE = 'compass-consulting-crm-v1';
const sha = value => createHash('sha256').update(value).digest('hex');
const escape = value => String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
const trusted = path => readFile(new URL('./templates/' + path,import.meta.url),'utf8');

let cachedTemplateFiles;
let cachedCrmFiles;
function sourceFiles(value,{assets=[],trustedAssets=false}={}) {
  const manifest=validateApplicationManifest(value);
  if(!manifest)throw Object.assign(new Error('Invalid application manifest.'),{code:'invalid_manifest'});
  if(!Array.isArray(assets)||assets.length>ASSET_LIMITS.activeFiles)throw Error('Invalid application assets.');
  if(manifest.mobile){
    if(assets.length)throw Error('Mobile attachments are unsupported.');
    return {manifest,files:[...configuredMobileFiles(manifest),{path:'manifest.json',content:JSON.stringify(manifest,null,2)+'\n'}]};
  }
  if(manifest.crm) {
    if(assets.length)throw Error('CRM attachments are unsupported.');
    cachedCrmFiles ||= CRM_FILES.map(path=>({path,content:readFileSync(new URL(path==='lib/schema.mjs'?'./templates/lib/schema.mjs':'./crm/template/'+path,import.meta.url),'utf8')}));
    return {manifest,files:[...cachedCrmFiles.map(file=>({...file})),{path:'manifest.json',content:JSON.stringify(manifest,null,2)+'\n'}]};
  }
  const ids=new Set();let total=0;
  const images=assets.map(asset=>{
    if(typeof asset.id!=='string'||!/^asset_[a-zA-Z0-9_-]{1,74}$/.test(asset.id)||ids.has(asset.id))throw Error('Invalid application asset.');ids.add(asset.id);
    const checked=trustedAssets?{data:Buffer.from(asset.data),mime:asset.mime,width:asset.width,height:asset.height,bytes:asset.data.length,sha256:sha(asset.data)}:inspectImage(asset.data,asset.mime);total+=checked.bytes;
    if(total>ASSET_LIMITS.applicationBytes||checked.sha256!==asset.sha256)throw Error('Invalid application asset.');
    return {...asset,...checked};
  }).sort((a,b)=>a.id.localeCompare(b.id));
  if(Object.values(manifest.assets||{}).some(id=>!ids.has(id)))throw Object.assign(new Error('An application asset is unavailable.'),{status:409,code:'asset_reference_missing'});
  cachedTemplateFiles ||= FILES.map(path=>({path,content:readFileSync(new URL('./templates/'+path,import.meta.url),'utf8')}));
  const files=cachedTemplateFiles.map(file=>({...file}));
  files.push({path:'manifest.json',content:JSON.stringify(manifest,null,2)+'\n'});
  if(images.length){
    files.push({path:'assets.json',content:JSON.stringify({schema:1,assets:images.map(asset=>({id:asset.id,mime:asset.mime,width:asset.width,height:asset.height,bytes:asset.bytes,sha256:asset.sha256}))},null,2)+'\n'});
    files.push(...images.map(asset=>({path:assetFilename(asset),content:asset.data.toString('base64'),encoding:'base64',mime:asset.mime})));
  }
  return{manifest,files};
}
export function createApplicationFileMetadata(value,options) {
  return sourceFiles(value,options).files.map(file=>{const bytes=Buffer.from(file.content,file.encoding==='base64'?'base64':'utf8');return{path:file.path,bytes:bytes.length,sha256:sha(bytes)}}).sort((a,b)=>a.path.localeCompare(b.path));
}
export async function createApplicationBundle(value,options) {
  const {manifest,files}=sourceFiles(value,options);
  return{schema:1,template:manifest.mobile?MOBILE_TEMPLATE:manifest.crm?CRM_TEMPLATE:'compass-crud-v1',manifest,files,sha256:sha(JSON.stringify(files))};
}

export async function renderApplicationPreview(value) {
  const manifest = validateApplicationManifest(value);
  if (!manifest) throw Object.assign(new Error('Invalid application manifest.'),{code:'invalid_manifest'});
  const [markup,core,bridge,css] = await Promise.all(['public/index.html','public/client-core.js','public/bridge.js','public/styles.css'].map(trusted));
  const script = core + '\n' + bridge;
  const hash = content => createHash('sha256').update(content).digest('base64');
  const policy = `default-src 'none';script-src 'sha256-${hash(script)}';style-src 'sha256-${hash(css)}';connect-src 'none';img-src data:;font-src 'none';object-src 'none';base-uri 'none';form-action 'none'`;
  return markup.replace('<title>Application</title>',()=>`<title>${escape(manifest.title)}</title><meta http-equiv="Content-Security-Policy" content="${escape(policy)}">`)
    .replace('<link rel="stylesheet" href="/styles.css">',()=>`<style>${css}</style>`)
    .replace('<script src="/client-core.js" defer></script><script src="/app.js" defer></script>','')
    .replace('<section id="auth-panel" class="auth-panel">','<section id="auth-panel" class="auth-panel" hidden>')
    .replace('<body>',()=>`<body data-manifest="${escape(JSON.stringify(manifest))}">`)
    .replace('</body>',()=>`<script>${script}</script></body>`);
}

export function exportApplicationZip(bundle) {
  const mobile=bundle?.template===MOBILE_TEMPLATE;
  const crm=bundle?.template===CRM_TEMPLATE;
  const curated=mobile||crm;
  const templates=mobile?mobileTemplateFiles().map(file=>file.path):crm?CRM_FILES:FILES;
  const minimum=templates.length+1;
  if ((!curated&&bundle?.template!=='compass-crud-v1')||!Array.isArray(bundle.files)||bundle.files.length<minimum||bundle.files.length>minimum+(curated?0:1+ASSET_LIMITS.activeFiles)) throw Error('Invalid application bundle.');
  const allowed = new Set([...templates,'manifest.json',...(curated?[]:['assets.json'])]);
  const files = bundle.files.map(file => {
    const generatedAsset=!curated&&/^public\/assets\/asset_[a-zA-Z0-9_-]{1,74}\.(?:png|jpg)$/.test(file.path);
    const binary=generatedAsset||(mobile&&isNativeImage(file.path));
    if ((!allowed.has(file.path)&&!generatedAsset) || (binary ? file.encoding!=='base64' || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.content||'') : file.encoding!==undefined) || typeof file.content !== 'string') throw Error('Invalid source path.');
    return { path: file.path, bytes: Buffer.from(file.content, binary ? 'base64' : 'utf8') };
  });
  return encodeZip(files, ASSET_LIMITS.applicationBytes + 1024 * 1024);
}
