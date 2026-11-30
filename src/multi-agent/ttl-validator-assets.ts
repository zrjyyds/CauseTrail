import { createHash } from 'node:crypto'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { createTTLRunner } from './real-model-coding-trial-task.js'
import { TTL_DOCKER_CAPABILITY_GUARD, TTL_DOCKER_CAPABILITY_REQUIREMENTS } from './ttl-docker-capability-contract.js'

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const names = ['missing', 'live and exact expiry', 'replacement resets ttl', 'independent keys',
  'stored undefined exists', 'expired delete returns false', 'invalid ttl preserves value',
  'fractional ttl', 'invalid clock and overflow', 'default clock']

/** This fixes portable test bytes, not an execution authority. In particular the
 * existing runner evaluates the candidate in its own Node process. */
export function preparePortableTTLValidatorAssets(compiler: string) {
  if (!compiler || Buffer.byteLength(compiler) > 16 * 1024 * 1024 || compiler.includes('\0')) {
    throw new Error('TTL_VALIDATOR_COMPILER_ASSET_REJECTED')
  }
  const runner = createTTLRunner('./trusted/ttl-compiler.mjs', true)
  const expectedStdout = JSON.stringify({ typecheck: 'PASS', passed: names.length, failed: 0,
    results: names.map(name => ({ name, pass: true })) }) + '\n'
  const files = Object.freeze([
    Object.freeze({ path: 'trusted/ttl-compiler.mjs', bytes: Buffer.byteLength(compiler), sha256: sha256(compiler) }),
    Object.freeze({ path: 'ttl-runner.mjs', bytes: Buffer.byteLength(runner), sha256: sha256(runner) }),
  ])
  const totalBytes = files.reduce((total, file) => total + file.bytes, 0)
  const currentBridgeLimits = Object.freeze({ fileBytes: 131072, totalBytes: 1048576, frameBytes: 2097152 })
  const exceedsBridgeInput = files.some(file => file.bytes > currentBridgeLimits.fileBytes)
    || totalBytes > currentBridgeLimits.totalBytes
  const contract = Object.freeze({ protocol: 'causetrail-portable-ttl-validator-assets-v1' as const,
    candidateLogicalPath: 'src/ttl-cache.ts', files, totalBytes,
    invocation: Object.freeze({ command: 'PINNED_NODE_RUNTIME_REQUIRED', args: Object.freeze(['ttl-runner.mjs']),
      workingDirectory: 'FRESH_CONTROL_OWNED_WORKSPACE', input: 'MINICODE_CODING_FILES' }),
    libraries: 'SEALED_IN_COMPILER' as const,
    expectedStdoutSha256: sha256(expectedStdout), expectedStderrSha256: sha256(''),
    currentBridgeLimits, currentBridgeCompatibility: exceedsBridgeInput ? 'BLOCKED_ASSET_LIMIT' as const : 'BYTES_ONLY_NOT_DISPATCH_AUTHORIZATION' as const,
    candidateIsolation: 'SAME_NODE_PROCESS_TEST_ONLY' as const,
    trustedRuntimeSource: 'NOT_DEPLOYED' as const, executionAuthority: 'NONE' as const,
    formalAcceptance: 'NOT_VERIFIED' as const, liveEnabled: false as const })
  return Object.freeze({ compiler, runner, expectedStdout, contract, assetDigest: sha256Canonical(contract) })
}

/** The controller compiles and judges; only the child evaluates the candidate.
 * These ordinary same-account processes are a TEST_ONLY protocol, not an OS
 * authority. Formal use additionally needs the protected assets and Sandbox. */
export function prepareSeparatedTTLValidatorAssets(compiler: string) {
  const legacy = preparePortableTTLValidatorAssets(compiler)
  const boundary = legacy.runner.indexOf('const exports={};')
  if (boundary < 0) throw new Error('TTL_VALIDATOR_COMPILER_BOUNDARY_REJECTED')
  const candidateWorker = `import fs from 'node:fs'
const raw=fs.readFileSync(0,'utf8')
if(Buffer.byteLength(raw)>262144)throw new Error('CANDIDATE_INPUT_LIMIT')
const request=JSON.parse(raw)
if(request.protocol!=='causetrail-ttl-candidate-input-v1'||typeof request.nonce!=='string'||!Array.isArray(request.cases))throw new Error('CANDIDATE_INPUT_REJECTED')
const output={};new Function('exports',request.compiled)(output)
const encode=value=>value===undefined?{kind:'undefined'}:typeof value==='number'?{kind:'number',value}:typeof value==='boolean'?{kind:'boolean',value}:{kind:'invalid'}
const observations=request.cases.map(test=>{
 let now=test.initialNow??0;const key={};const original=Date.now
 Date.now=()=>now
 try{
  const cache=test.defaultClock?new output.TTLCache():new output.TTLCache(()=>now)
  const resolve=value=>value&&typeof value==='object'&&value.$key?key:value&&typeof value==='object'&&value.$undefined?undefined:value&&typeof value==='object'&&value.$number?({NaN,Infinity,'-Infinity':-Infinity,MAX:Number.MAX_VALUE})[value.$number]:value
  const values=[]
  for(const step of test.steps){
   if(step[0]==='clock'){now=resolve(step[1]);continue}
   try{
    const result=cache[step[0]](...step.slice(1).map(resolve))
    values.push(step[0]==='set'?{kind:'ok'}:encode(result))
   }catch(error){values.push({kind:'error',name:error&&error.name})}
  }
  return {id:test.id,values}
 }finally{Date.now=original}
})
process.stdout.write(JSON.stringify({protocol:'causetrail-ttl-candidate-observations-v1',nonce:request.nonce,observations})+'\\n')
`
  const runner = legacy.runner.slice(0, boundary) + `
const {spawnSync}=await import('node:child_process')
const {randomUUID}=await import('node:crypto')
const {fileURLToPath}=await import('node:url')
const u={kind:'undefined'},ok={kind:'ok'},yes={kind:'boolean',value:true},no={kind:'boolean',value:false}
const number=value=>({kind:'number',value}),range={kind:'error',name:'RangeError'}
const cases=[
 {id:0,steps:[['get','x'],['has','x'],['delete','x']],expected:[u,no,no]},
 {id:1,initialNow:10,steps:[['set','x',7,5],['clock',14],['get','x'],['has','x'],['clock',15],['get','x'],['has','x']],expected:[ok,number(7),yes,u,no]},
 {id:2,steps:[['set','x',1,3],['clock',2],['set','x',2,5],['clock',3],['get','x'],['clock',7],['has','x']],expected:[ok,ok,number(2),no]},
 {id:3,steps:[['set',{$key:true},9,1],['set','other',8,1],['get',{$key:true}],['get','other']],expected:[ok,ok,number(9),number(8)]},
 {id:4,steps:[['set','x',{$undefined:true},1],['get','x'],['has','x'],['delete','x'],['delete','x']],expected:[ok,u,yes,yes,no]},
 {id:5,steps:[['set','x',1,1],['clock',1],['delete','x']],expected:[ok,no]},
 {id:6,steps:[['set','x',7,10],...[0,-1,{$number:'NaN'},{$number:'Infinity'},{$number:'-Infinity'}].flatMap(ttl=>[['set','x',9,ttl],['get','x']])],expected:[ok,...Array.from({length:5},()=>[range,number(7)]).flat()]},
 {id:7,steps:[['set','x',1,0.5],['clock',0.49],['has','x'],['clock',0.5],['has','x']],expected:[ok,yes,no]},
 {id:8,steps:[['set','x',7,10],['clock',{$number:'Infinity'}],['set','x',9,1],['clock',0],['get','x'],['clock',{$number:'MAX'}],['set','y',1,{$number:'MAX'}]],expected:[ok,range,number(7),range]},
 {id:9,initialNow:100,defaultClock:true,steps:[['set','x',1,2],['clock',102],['has','x']],expected:[ok,no]}
]
const nonce=randomUUID()
const child=spawnSync(process.execPath,[fileURLToPath(new URL('./ttl-candidate-worker.mjs',import.meta.url))],{
 cwd:process.cwd(),windowsHide:true,encoding:'utf8',timeout:4000,maxBuffer:131072,
 env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR},
 input:JSON.stringify({protocol:'causetrail-ttl-candidate-input-v1',nonce,compiled:compiled.outputText,cases:cases.map(({expected,...test})=>test)})})
assert.equal(child.error,undefined,'CANDIDATE_PROCESS_ERROR')
assert.equal(child.signal,null,'CANDIDATE_PROCESS_SIGNAL')
assert.equal(child.status,0,'CANDIDATE_PROCESS_NONZERO')
assert.equal(child.stderr,'','CANDIDATE_PROCESS_STDERR')
const response=JSON.parse(child.stdout)
assert.deepEqual(Object.keys(response).sort(),['nonce','observations','protocol'])
assert.equal(response.protocol,'causetrail-ttl-candidate-observations-v1')
assert.equal(response.nonce,nonce)
assert.equal(response.observations.length,cases.length)
const names=${JSON.stringify(names)}
const results=cases.map((test,index)=>{
 try{assert.deepEqual(response.observations[index],{id:test.id,values:test.expected});return {name:names[index],pass:true}}
 catch{return {name:names[index],pass:false}}
})
console.log(JSON.stringify({typecheck:'PASS',passed:results.filter(item=>item.pass).length,failed:results.filter(item=>!item.pass).length,results}))
if(results.some(item=>!item.pass))process.exitCode=1
`
  const files = Object.freeze([
    Object.freeze({ path: 'trusted/ttl-compiler.mjs', bytes: Buffer.byteLength(compiler), sha256: sha256(compiler) }),
    Object.freeze({ path: 'ttl-controller.mjs', bytes: Buffer.byteLength(runner), sha256: sha256(runner) }),
    Object.freeze({ path: 'ttl-candidate-worker.mjs', bytes: Buffer.byteLength(candidateWorker), sha256: sha256(candidateWorker) }),
  ])
  const contract = Object.freeze({ protocol: 'causetrail-separated-ttl-validator-assets-v1' as const,
    directory: 'validator-assets' as const, candidateLogicalPath: 'src/ttl-cache.ts', files,
    expectedStdoutSha256: sha256(legacy.expectedStdout), expectedStderrSha256: sha256(''),
    candidateIsolation: 'SEPARATE_PROCESS_TEST_ONLY' as const,
    deployment: 'PROTECTED_INSTALLATION_INVENTORY_AND_READONLY_READBACK_REQUIRED' as const,
    bridgeTransport: 'ASSET_REFERENCE_ONLY_NO_LARGE_COMPILER_TRANSFER' as const,
    executionAuthority: 'NONE' as const, formalAcceptance: 'NOT_VERIFIED' as const, liveEnabled: false as const })
  return Object.freeze({ compiler, runner, candidateWorker, expectedStdout: legacy.expectedStdout,
    contract, assetDigest: sha256Canonical(contract) })
}

type TTLBehaviorCase = { id: number; initialNow?: number; defaultClock?: boolean; steps: unknown[][]; expected: unknown[] }
function dockerTTLBehaviorCases(): TTLBehaviorCase[] {
  const u = { kind: 'undefined' }, ok = { kind: 'ok' }, yes = { kind: 'boolean', value: true }, no = { kind: 'boolean', value: false }
  const number = (value: number) => ({ kind: 'number', value }), range = { kind: 'error', name: 'RangeError' }
  return [
    { id: 0, steps: [['get', 'x'], ['has', 'x'], ['delete', 'x']], expected: [u, no, no] },
    { id: 1, initialNow: 10, steps: [['set', 'x', 7, 5], ['clock', 14], ['get', 'x'], ['has', 'x'], ['clock', 15], ['get', 'x'], ['has', 'x']], expected: [ok, number(7), yes, u, no] },
    { id: 2, steps: [['set', 'x', 1, 3], ['clock', 2], ['set', 'x', 2, 5], ['clock', 3], ['get', 'x'], ['clock', 7], ['has', 'x']], expected: [ok, ok, number(2), no] },
    { id: 3, steps: [['set', { $key: true }, 9, 1], ['set', 'other', 8, 1], ['get', { $key: true }], ['get', 'other']], expected: [ok, ok, number(9), number(8)] },
    { id: 4, steps: [['set', 'x', { $undefined: true }, 1], ['get', 'x'], ['has', 'x'], ['delete', 'x'], ['delete', 'x']], expected: [ok, u, yes, yes, no] },
    { id: 5, steps: [['set', 'x', 1, 1], ['clock', 1], ['delete', 'x']], expected: [ok, no] },
    { id: 6, steps: [['set', 'x', 7, 10], ...[0, -1, { $number: 'NaN' }, { $number: 'Infinity' }, { $number: '-Infinity' }].flatMap(ttl => [['set', 'x', 9, ttl], ['get', 'x']])], expected: [ok, ...Array.from({ length: 5 }, () => [range, number(7)]).flat()] },
    { id: 7, steps: [['set', 'x', 1, 0.5], ['clock', 0.49], ['has', 'x'], ['clock', 0.5], ['has', 'x']], expected: [ok, yes, no] },
    { id: 8, steps: [['set', 'x', 7, 10], ['clock', { $number: 'Infinity' }], ['set', 'x', 9, 1], ['clock', 0], ['get', 'x'], ['clock', { $number: 'MAX' }], ['set', 'y', 1, { $number: 'MAX' }]], expected: [ok, range, number(7), range] },
    { id: 9, initialNow: 100, defaultClock: true, steps: [['set', 'x', 1, 2], ['clock', 102], ['has', 'x']], expected: [ok, no] },
  ]
}

/** Expected values stay in the trusted host. The candidate receives operations,
 * a nonce and compiled code, never a result template or authority capability. */
export function createDockerTTLBehaviorInput(compiled: string, nonce: string) {
  if (!compiled || Buffer.byteLength(compiled) > 131072 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(nonce)) throw new Error('TTL_DOCKER_BEHAVIOR_INPUT_REJECTED')
  return { protocol: 'causetrail-ttl-candidate-input-v1', nonce, compiled,
    cases: dockerTTLBehaviorCases().map(({ expected: _expected, ...test }) => test) }
}

export function evaluateDockerTTLBehaviorOutput(stdout: string, nonce: string) {
  if (Buffer.byteLength(stdout) > 131072) throw new Error('TTL_DOCKER_OBSERVATION_LIMIT')
  let value: unknown
  try { value = JSON.parse(stdout) } catch { throw new Error('TTL_DOCKER_OBSERVATION_REJECTED') }
  const expected = { protocol: 'causetrail-ttl-candidate-observations-v1', nonce,
    observations: dockerTTLBehaviorCases().map(test => ({ id: test.id, values: test.expected })) }
  if (sha256Canonical(value) !== sha256Canonical(expected)) throw new Error('TTL_DOCKER_BEHAVIOR_REJECTED')
  return Object.freeze({ status: 'TRUSTED_HOST_BEHAVIOR_VERIFIED' as const, checks: names.length,
    observationsSha256: sha256(stdout), expectedDigest: sha256Canonical(expected) })
}

export function inspectDockerTTLCompileOutput(stdout: string, nonce: string, candidateSha256: string) {
  if (Buffer.byteLength(stdout) > 262144) throw new Error('TTL_DOCKER_COMPILER_OUTPUT_LIMIT')
  let value: { protocol?: string; nonce?: string; candidateSha256?: string; compiled?: string; compiledSha256?: string }
  try { value = JSON.parse(stdout) } catch { throw new Error('TTL_DOCKER_COMPILER_OUTPUT_REJECTED') }
  if (!value || Object.keys(value).sort().join(',') !== 'candidateSha256,compiled,compiledSha256,nonce,protocol'
    || value.protocol !== 'causetrail-ttl-compiled-v1' || value.nonce !== nonce || value.candidateSha256 !== candidateSha256
    || typeof value.compiled !== 'string' || !value.compiled || Buffer.byteLength(value.compiled) > 131072
    || value.compiledSha256 !== sha256(value.compiled)) throw new Error('TTL_DOCKER_COMPILER_OUTPUT_REJECTED')
  return Object.freeze({ compiled: value.compiled, compiledSha256: value.compiledSha256 })
}

/** The compiler container never evaluates candidate code. Its large sealed
 * compiler must come from a fixed protected read-only asset source, not input. */
export function prepareDockerTTLValidatorAssets(compiler: string) {
  const legacy = preparePortableTTLValidatorAssets(compiler)
  const boundary = legacy.runner.indexOf('const exports={};')
  if (boundary < 0) throw new Error('TTL_VALIDATOR_COMPILER_BOUNDARY_REJECTED')
  const compileBoundary = legacy.runner.indexOf('const options={')
  if (compileBoundary < 0 || compileBoundary >= boundary) throw new Error('TTL_VALIDATOR_COMPILER_BOUNDARY_REJECTED')
  const compileRunner = legacy.runner.slice(0, compileBoundary) + TTL_DOCKER_CAPABILITY_GUARD
    + legacy.runner.slice(compileBoundary, boundary) + `
const {createHash}=await import('node:crypto')
const challenge=JSON.parse(fs.readFileSync('validator-challenge.json','utf8'))
const hash=value=>createHash('sha256').update(value).digest('hex')
assert.equal(challenge.protocol,'causetrail-ttl-compile-challenge-v1')
assert.equal(typeof challenge.nonce,'string')
assert.equal(hash(source),challenge.candidateSha256)
console.log(JSON.stringify({protocol:'causetrail-ttl-compiled-v1',nonce:challenge.nonce,candidateSha256:challenge.candidateSha256,compiled:compiled.outputText,compiledSha256:hash(compiled.outputText)}))
`
  // Only the sealed compiler's capability-checked output may reach this adapter.
  // The candidate has no permitted syntax for process/IO, callbacks, globals,
  // dynamic properties, assignments or access to the collector's machinery.
  const candidateAdapter: string = `import readline from 'node:readline'
const input=readline.createInterface({input:process.stdin,crlfDelay:Infinity})
let Candidate,cache,key,now=0,seq=0,nonce
const clock=()=>now
Date.now=clock
const resolve=value=>value&&typeof value==='object'&&value.$key?key:value&&typeof value==='object'&&value.$undefined?undefined:value&&typeof value==='object'&&value.$number?({NaN,Infinity,'-Infinity':-Infinity,MAX:Number.MAX_VALUE})[value.$number]:value
const encode=value=>value===undefined?{kind:'undefined'}:typeof value==='number'?{kind:'number',value}:typeof value==='boolean'?{kind:'boolean',value}:{kind:'invalid'}
for await(const line of input){
 if(Buffer.byteLength(line)>262144)throw new Error('TTL_ADAPTER_INPUT_LIMIT')
 const request=JSON.parse(line)
 if(request.seq!==seq++)throw new Error('TTL_ADAPTER_SEQUENCE_REJECTED')
 let value={kind:'ack'}
 if(request.kind==='INIT'){
  if(Candidate||typeof request.compiled!=='string'||typeof request.nonce!=='string')throw new Error('TTL_ADAPTER_INIT_REJECTED')
  nonce=request.nonce
  const output={};new Function('exports',request.compiled)(output);Candidate=output.TTLCache
  if(typeof Candidate!=='function')throw new Error('TTL_ADAPTER_CLASS_REJECTED')
 }else if(!Candidate||request.nonce!==nonce)throw new Error('TTL_ADAPTER_BINDING_REJECTED')
 else if(request.kind==='RESET'){
  now=request.now;key=Object.freeze({});cache=request.defaultClock?new Candidate():new Candidate(clock)
 }else if(request.kind==='CLOCK')now=resolve(request.now)
 else if(request.kind==='CALL'){
  if(!cache||!['set','get','has','delete'].includes(request.method)||!Array.isArray(request.args))throw new Error('TTL_ADAPTER_CALL_REJECTED')
  try{const result=cache[request.method](...request.args.map(resolve));value=request.method==='set'?{kind:'ok'}:encode(result)}
  catch(error){value={kind:'error',name:error instanceof RangeError?'RangeError':'UNEXPECTED_ERROR'}}
 }else if(request.kind==='CLOSE'){
  process.stdout.write(JSON.stringify({protocol:'causetrail-ttl-step-v1',nonce,seq:request.seq,value})+'\\n');input.close();break
 }else throw new Error('TTL_ADAPTER_OPERATION_REJECTED')
 process.stdout.write(JSON.stringify({protocol:'causetrail-ttl-step-v1',nonce,seq:request.seq,value})+'\\n')
}
`
  const candidateWorker = `import fs from 'node:fs'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import readline from 'node:readline'
import {fileURLToPath} from 'node:url'
const raw=fs.readFileSync('validator-candidate-input.json','utf8')
assert.ok(Buffer.byteLength(raw)<=262144,'TTL_COLLECTOR_INPUT_LIMIT')
const request=JSON.parse(raw)
const cases=${JSON.stringify(dockerTTLBehaviorCases().map(({ expected: _expected, ...test }) => test))}
assert.equal(request.protocol,'causetrail-ttl-candidate-input-v1')
assert.equal(typeof request.nonce,'string')
assert.equal(typeof request.compiled,'string')
assert.equal(JSON.stringify(request.cases),JSON.stringify(cases),'TTL_COLLECTOR_CASES_REJECTED')
const child=spawn(process.execPath,[fileURLToPath(new URL('./ttl-candidate-adapter.mjs',import.meta.url))],{
 cwd:process.cwd(),windowsHide:true,env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR},stdio:['pipe','pipe','pipe']})
let childError,stderr='',stdoutBytes=0,seq=0,closing=false,closeResult
const closed=new Promise(resolve=>child.once('close',(code,signal)=>{closeResult={code,signal};resolve(closeResult)}))
child.once('error',error=>{childError=error})
child.stderr.on('data',chunk=>{stderr+=chunk.toString('utf8');if(Buffer.byteLength(stderr)>131072)child.kill()})
child.stdout.on('data',chunk=>{stdoutBytes+=chunk.length;if(stdoutBytes>131072)child.kill()})
child.stdin.on('error',error=>{childError=error})
const lines=readline.createInterface({input:child.stdout,crlfDelay:Infinity})
const iterator=lines[Symbol.asyncIterator]()
const timer=setTimeout(()=>{childError=new Error('TTL_COLLECTOR_CHILD_TIMEOUT');child.kill()},5000)
const exchange=async command=>{
 if(childError||closeResult)throw childError??new Error('TTL_COLLECTOR_CHILD_CLOSED')
 const current=seq++
 child.stdin.write(JSON.stringify({...command,nonce:request.nonce,seq:current})+'\\n')
 const line=await iterator.next()
 assert.equal(line.done,false,'TTL_COLLECTOR_CHILD_EOF')
 const response=JSON.parse(line.value)
 assert.deepEqual(Object.keys(response).sort(),['nonce','protocol','seq','value'])
 assert.equal(response.protocol,'causetrail-ttl-step-v1');assert.equal(response.nonce,request.nonce);assert.equal(response.seq,current)
 const value=response.value
 assert.ok(value&&typeof value==='object'&&!Array.isArray(value),'TTL_COLLECTOR_PRIMITIVE_REQUIRED')
 const keys=Object.keys(value).sort().join(',')
 if(['ack','ok','undefined','invalid'].includes(value.kind))assert.equal(keys,'kind')
 else if(value.kind==='boolean')assert.ok(keys==='kind,value'&&typeof value.value==='boolean')
 else if(value.kind==='number')assert.ok(keys==='kind,value'&&typeof value.value==='number'&&Number.isFinite(value.value))
 else if(value.kind==='error')assert.ok(keys==='kind,name'&&['RangeError','UNEXPECTED_ERROR'].includes(value.name))
 else throw new Error('TTL_COLLECTOR_PRIMITIVE_REJECTED')
 if(command.kind!=='CALL')assert.deepEqual(value,{kind:'ack'})
 else assert.notEqual(value.kind,'ack')
 return value
}
const observations=[]
try{
 await exchange({kind:'INIT',compiled:request.compiled})
 for(const test of cases){
  await exchange({kind:'RESET',now:test.initialNow??0,defaultClock:test.defaultClock??false})
  const values=[]
  for(const step of test.steps){
   if(step[0]==='clock')await exchange({kind:'CLOCK',now:step[1]})
   else values.push(await exchange({kind:'CALL',method:step[0],args:step.slice(1)}))
  }
  observations.push({id:test.id,values})
 }
 await exchange({kind:'CLOSE'});closing=true;child.stdin.end()
 assert.equal((await iterator.next()).done,true,'TTL_COLLECTOR_EXTRA_OUTPUT')
 const exit=await closed
 assert.equal(childError,undefined);assert.equal(exit.code,0);assert.equal(exit.signal,null);assert.equal(stderr,'')
 process.stdout.write(JSON.stringify({protocol:'causetrail-ttl-candidate-observations-v1',nonce:request.nonce,observations})+'\\n')
}finally{
 clearTimeout(timer);lines.close()
 if(!closing||!closeResult){child.kill();await closed}
}
`
  const files = Object.freeze([
    Object.freeze({ path: 'trusted/ttl-compiler.mjs', bytes: Buffer.byteLength(compiler), sha256: sha256(compiler) }),
    Object.freeze({ path: 'ttl-compile.mjs', bytes: Buffer.byteLength(compileRunner), sha256: sha256(compileRunner) }),
    Object.freeze({ path: 'ttl-candidate-worker.mjs', bytes: Buffer.byteLength(candidateWorker), sha256: sha256(candidateWorker) }),
    Object.freeze({ path: 'ttl-candidate-adapter.mjs', bytes: Buffer.byteLength(candidateAdapter), sha256: sha256(candidateAdapter) }),
  ])
  const contract = Object.freeze({ protocol: 'causetrail-docker-ttl-validator-assets-v1' as const, files,
    compilerInvocation: '/workspace/causetrail-trusted-validator/ttl-compile.mjs', candidateInvocation: 'ttl-candidate-worker.mjs',
    behaviorDefinitionDigest: sha256Canonical(dockerTTLBehaviorCases()),
    capabilityRequirements: TTL_DOCKER_CAPABILITY_REQUIREMENTS,
    capabilityGuardSha256: sha256(TTL_DOCKER_CAPABILITY_GUARD),
    observationIsolation: 'CAPABILITY_CHECKED_TTL_CHILD_WITH_TRUSTED_STEP_COLLECTOR' as const,
    candidateIsolation: 'SEPARATE_DOCKER_CONTAINERS' as const,
    assetAuthority: 'PROTECTED_READONLY_DEPLOYMENT_REQUIRED' as const,
    bridgeCompilerBytes: 0, formalAcceptance: 'NOT_VERIFIED' as const })
  return Object.freeze({ compiler, compileRunner, candidateWorker, candidateAdapter, contract, testManifestDigest: sha256Canonical(contract) })
}
