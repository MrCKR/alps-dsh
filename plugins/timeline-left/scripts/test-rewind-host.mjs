import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';

const harnessRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const projectArgument=process.argv.find(arg=>arg.startsWith('--project-root='));
const projectRoot=projectArgument?path.resolve(projectArgument.slice('--project-root='.length)):harnessRoot;
const executable=process.env.DSH_NODE_EXECUTABLE;
const anchor=process.env.DSH_INSTALL_DIR;
if(!executable||!anchor)throw Error('Set DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR from the running DSH installation; no PATH fallback is allowed.');
if(!fs.statSync(executable).isFile())throw Error('DSH_NODE_EXECUTABLE is not a file.');
const codeRoot=path.join(projectRoot,'third-party','rewind');
const loader=path.join(harnessRoot,'test','host-runtime-loader.mjs');
const receiptTest=path.join(harnessRoot,'test','rewind-receipts.host.mjs');
const expected=['disk-pressure.test.mjs','engine.test.mjs','lock-waits.test.mjs','path-checks.test.mjs','shortcuts.test.mjs','storage.test.mjs'];
for(const file of [...expected.map(name=>path.join(codeRoot,'test',name)),loader,receiptTest])if(!fs.statSync(file).isFile())throw Error('Missing test input: '+file);
const temporaryParent=path.resolve(os.tmpdir());
const temporaryRoot=fs.mkdtempSync(path.join(temporaryParent,'dsh-rewind-host-'));
const fixtures=path.join(temporaryRoot,'fixtures');fs.mkdirSync(fixtures);
const environment={...process.env,ELECTRON_RUN_AS_NODE:'1',TEMP:fixtures,TMP:fixtures,TMPDIR:fixtures,DSH_HOME:path.join(temporaryRoot,'profile'),DSH_PROFILE_DIR:path.join(temporaryRoot,'profile'),GIT_CEILING_DIRECTORIES:temporaryRoot,REWIND_HOST_CODE_ROOT:codeRoot};
const outcomes=[];
function run(label,args){
 console.log('\n[rewind-host] '+label);
 const result=spawnSync(executable,args,{cwd:projectRoot,env:environment,stdio:'inherit'});
 if(result.error)console.error(result.error.message);
 const passed=result.status===0&&!result.error;outcomes.push({label,passed});return passed;
}
console.log('[rewind-host] isolated fixtures: '+temporaryRoot);
try{
 const verified=run('Verify installed runtime and SDK',['--import',pathToFileURL(loader).href,'--eval',"console.log('[rewind-host] installation verified')"]);
 if(verified){
  for(const name of expected)run(name,['--import',pathToFileURL(loader).href,path.join(codeRoot,'test',name)]);
  run('strict codec and receipt failure recovery',['--import',pathToFileURL(loader).href,receiptTest]);
 }
 const failed=outcomes.filter(item=>!item.passed);
 console.log('\n[rewind-host] '+(failed.length?'FAILED: '+failed.map(item=>item.label).join(', '):'PASS: six upstream files and eight Host import/receipt/codec/failure tests'));
 process.exitCode=failed.length?1:0;
}finally{
 if(process.exitCode===0){
  const resolved=path.resolve(temporaryRoot);
  if(path.dirname(resolved)!==temporaryParent||!path.basename(resolved).startsWith('dsh-rewind-host-'))throw Error('Unexpected cleanup target; refusing removal.');
  fs.rmSync(resolved,{recursive:true,force:true});
 }else console.error('[rewind-host] failure fixtures retained: '+temporaryRoot);
}
