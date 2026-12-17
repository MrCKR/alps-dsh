import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire,isBuiltin,registerHooks,syncBuiltinESMExports} from 'node:module';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';

const installation=process.env.DSH_INSTALL_DIR;
if(!installation||!path.isAbsolute(installation))throw Error('DSH_INSTALL_DIR must identify an absolute installation anchor.');
const [major,minor]=process.versions.node.split('.').map(Number);
if(major<24||(major===24&&minor<9))throw Error('Host audit requires Node >=24.9 and node:module.registerHooks.');
if(installation.includes('app.asar')&&!process.versions.electron)throw Error('An ASAR installation must be tested through its Electron executable.');
if(fs.realpathSync(process.execPath)!==fs.realpathSync(process.env.DSH_NODE_EXECUTABLE))throw Error('Unexpected test runtime; use only DSH_NODE_EXECUTABLE.');
const anchor=createRequire(path.join(installation,'package.json'));
const runtimeVersion=JSON.parse(fs.readFileSync(anchor.resolve('@deepseek-ai/dsh/package.json'),'utf8')).version;
for(const name of ['@deepseek-ai/dsh','@deepseek-ai/dsh-session','@deepseek-ai/dsh-session-store','@deepseek-ai/dsh-session-data','@deepseek-ai/dsh-llm','@deepseek-ai/dsh-session-format-catalog']){
 const filename=anchor.resolve(name+'/package.json');
 const relative=path.relative(installation,filename);
 if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('SDK resolved outside installation: '+name);
 const manifest=JSON.parse(fs.readFileSync(filename,'utf8'));
 if(manifest.name!==name||manifest.version!==runtimeVersion)throw Error('Expected installed '+name+'@'+runtimeVersion+', received '+manifest.name+'@'+manifest.version);
}
const blocked=()=>{throw Error('Rewind Host audit prohibits network, model calls, and network services.');};
globalThis.fetch=blocked;
http.request=blocked;http.get=blocked;http.createServer=blocked;
https.request=blocked;https.get=blocked;https.createServer=blocked;
net.connect=blocked;net.createConnection=blocked;net.createServer=blocked;
net.Socket.prototype.connect=blocked;net.Server.prototype.listen=blocked;
tls.connect=blocked;tls.createServer=blocked;dgram.createSocket=blocked;
syncBuiltinESMExports();
const types=new Map();
function format(filename){
 if(filename.endsWith('.mjs'))return 'module';
 if(filename.endsWith('.cjs'))return 'commonjs';
 if(filename.endsWith('.json'))return 'json';
 let directory=path.dirname(filename);const visited=[];
 while(!types.has(directory)){
  visited.push(directory);let manifest;
  try{manifest=JSON.parse(fs.readFileSync(path.join(directory,'package.json'),'utf8'));}catch{}
  if(manifest){types.set(directory,manifest.type==='module'?'module':'commonjs');break;}
  const parent=path.dirname(directory);if(parent===directory){types.set(directory,'commonjs');break;}directory=parent;
 }
 const value=types.get(directory);for(const item of visited)types.set(item,value);return value;
}
let resolving=false;
registerHooks({
 resolve(specifier,context,nextResolve){
  if(resolving)return nextResolve(specifier,context);
  if(specifier.startsWith('node:')||specifier.startsWith('data:')||isBuiltin(specifier))return nextResolve(specifier,context);
  const resolveWith=require=>{resolving=true;try{return {url:pathToFileURL(require.resolve(specifier)).href,shortCircuit:true};}finally{resolving=false;}};
  if(specifier.startsWith('@deepseek-ai/'))return resolveWith(anchor);
  if(context.parentURL?.includes('app.asar/'))return resolveWith(createRequire(fileURLToPath(context.parentURL)));
  return nextResolve(specifier,context);
 },
 load(url,context,nextLoad){
  if(url.startsWith('file:')&&url.includes('app.asar/')){
   const filename=fileURLToPath(url);return {format:format(filename),source:fs.readFileSync(filename,'utf8'),shortCircuit:true};
  }
  return nextLoad(url,context);
 }
});
// The Host refuses to compose a bundle whose declared dsh requirement excludes
// the running release, so this audit applies the same rule to this package.
const {evaluatePluginCompatibility,pluginCompatibilityWarning}=await import(pathToFileURL(anchor.resolve('@deepseek-ai/dsh-app-boot')).href);
const ownManifest=JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json',import.meta.url)),'utf8'));
const incompatibility=evaluatePluginCompatibility(ownManifest,{},runtimeVersion);
if(incompatibility)throw Error(pluginCompatibilityWarning(incompatibility));
