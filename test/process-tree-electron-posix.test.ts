import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildFakeElectron } from './fixtures/fake-electron.js';
import { launchProvider, prepareProcessTree, type ProviderProcess } from '../src/process-tree.js';
import { childEnv } from '../src/env.js';

describe.runIf(process.platform !== 'win32')('the POSIX supervisor started by an Electron executable', () => {
  let root: string, electron: string;
  beforeAll(async () => { root = mkdtempSync(join(tmpdir(), 'prism-tree-electron-')); electron = buildFakeElectron(root); await prepareProcessTree(); }, 60_000);
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  for(const original of [undefined,'original-node-mode'])it.runIf(process.platform!=='win32')(`POSIX supervisor restores originally ${String(original)} Electron mode before provider and grandchild`,async()=>{
    const realNode=process.execPath;
    const env={...childEnv(process.env).env,PRISM_FAKE_ELECTRON_NODE:realNode,...(original===undefined?{}:{ELECTRON_RUN_AS_NODE:original})};
    delete (env as Record<string,string|undefined>).ELECTRON_RUN_AS_NODE;
    if(original!==undefined)(env as Record<string,string>).ELECTRON_RUN_AS_NODE=original;
    const execDescriptor=Object.getOwnPropertyDescriptor(process,'execPath')!;
    const versionDescriptor=Object.getOwnPropertyDescriptor(process.versions,'electron');
    let provider: ProviderProcess;
    Object.defineProperty(process,'execPath',{...execDescriptor,value:electron});
    Object.defineProperty(process.versions,'electron',{configurable:true,value:'fixture'});
    try {
      const code=`const {spawnSync}=require('child_process');const child=spawnSync(${JSON.stringify(realNode)},['-p','JSON.stringify(process.env.ELECTRON_RUN_AS_NODE??null)'],{encoding:'utf8'});console.log(JSON.stringify({provider:process.env.ELECTRON_RUN_AS_NODE??null,grandchild:JSON.parse(child.stdout)}));`;
      provider=launchProvider(realNode,['-e',code],{cwd:root,env});
    } finally {
      Object.defineProperty(process,'execPath',execDescriptor);
      if(versionDescriptor)Object.defineProperty(process.versions,'electron',versionDescriptor);else delete process.versions.electron;
    }
    let stdout='';provider.child.stdout!.on('data',b=>stdout+=b);provider.child.stderr!.resume();
    try {
      await new Promise<void>((resolve,reject)=>{provider.child.on('error',reject);provider.child.on('close',()=>resolve());});
      expect(JSON.parse(stdout)).toEqual({provider:original??null,grandchild:original??null});
    } finally {expect(await provider.stop({graceMs:0})).toMatchObject({treeVerified:true,treeEmpty:true,treeSurvivors:0});}
  });
});
