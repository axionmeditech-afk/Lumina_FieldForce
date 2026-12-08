import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {transformSync} from 'esbuild';
import ts from 'typescript';
import {readAuthIdentity,assertCredentialEmailOwner} from '../../server/services/auth-identity';
import {canonicalAccountId,IdentityRecoveryError,recoverAccountIdentity} from '../../server/services/identity-recovery';
import {accountGeneration} from '../../server/services/account-credentials';
import {provisioningConnection} from '../../server/services/provisioning-lock';
import {isDirectAuthSubject} from '../../server/services/auth-subject';

/** Execute selected production helpers without starting the server or loading deployment configuration. */
export function authRuntime(names:string[],globals:Record<string,unknown>={}) {
  const source=ts.createSourceFile('routes.ts',readFileSync('server/routes.ts','utf8'),ts.ScriptTarget.Latest,true);
  const code=names.map(name=>{const node=source.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text===name);assert(node,name);return node.getText(source);}).join('\n');
  const module={exports:{} as any};
  runInNewContext(transformSync(code+`\nmodule.exports={${names.join(',')}};`,{loader:'ts',format:'cjs'}).code,{
    module,exports:module.exports,Date,Error,console,accountGeneration,provisioningConnection,readAuthIdentity,assertCredentialEmailOwner,canonicalAccountId,IdentityRecoveryError,recoverAccountIdentity,isDirectAuthSubject,
    normalizeEmailKey:(v:any)=>String(v||'').trim().toLowerCase(),normalizeEmail:(v:string)=>v.trim().toLowerCase(),normalizeLoginKey:(v:string)=>v.trim().toLowerCase(),normalizeWhitespace:(v:any)=>String(v||'').trim(),
    isMySqlStateEnabled:()=>true,normalizeDepartmentForRole:()=>'',normalizeRole:(v:any)=>v,isSalesRole:(v:any)=>v==='salesperson',
    toIsoTimestamp:(v:any,fallback:string)=>v?new Date(v).toISOString():fallback,hashPassword:()=> 'hashed',
    DEFAULT_COMPANY_ID:'must-not-grant',DEFAULT_COMPANY_NAME:'Must not grant',
    authProfileConnection:{getStore:()=>undefined},
    normalizeCompanyIds:(v:any)=>Array.isArray(v)?v:[],...globals,
  });
  return module.exports;
}
