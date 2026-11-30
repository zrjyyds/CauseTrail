export const TTL_STARTER = `export class TTLCache<K, V> {
  constructor(private readonly clock: () => number = Date.now) {}
  set(_key: K, _value: V, _ttlMs: number): void { throw new Error('NOT_IMPLEMENTED') }
  get(_key: K): V | undefined { return undefined }
  has(_key: K): boolean { return false }
  delete(_key: K): boolean { return false }
}
`

export const TTL_REQUIREMENTS = Object.freeze([
  'Implement export class TTLCache<K,V> with optional constructor clock: () => number defaulting to Date.now.',
  'set(key,value,ttlMs):void stores or replaces a value. ttlMs must be finite and greater than zero; otherwise throw RangeError without changing existing state.',
  'get(key): V | undefined returns a live value; has(key):boolean reports presence including an explicitly stored undefined value.',
  'An entry is expired when clock() >= its insertion/replacement time + ttlMs. Expired entries cannot be retrieved and count as absent.',
  'delete(key):boolean removes an entry and returns true only for a currently live entry; deleting an expired or missing key returns false.',
  'Read the injected clock on operations, do not use real timers, networking, filesystem, imports, dynamic code evaluation or dependencies.',
  'Preserve the public generic TypeScript interface. Non-finite clock values or overflowed expiry must throw RangeError on set without changing existing state.',
])

/** V1 repair task: a working cache with one reproducible exact-expiry defect.
 * This is the input project, never a precomputed model answer. */
export const TTL_DEFECTIVE_STARTER = `export class TTLCache<K, V> {
  private readonly entries = new Map<K, { value: V; expires: number }>()
  constructor(private readonly clock: () => number = Date.now) {}
  set(key: K, value: V, ttlMs: number): void {
    const now = this.clock(), expires = now + ttlMs
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || !Number.isFinite(now) || !Number.isFinite(expires)) throw new RangeError('INVALID_TTL_OR_CLOCK')
    this.entries.set(key, { value, expires })
  }
  private live(key: K): { value: V; expires: number } | undefined {
    const entry = this.entries.get(key)
    if (entry && this.clock() > entry.expires) { this.entries.delete(key); return undefined }
    return entry
  }
  get(key: K): V | undefined { return this.live(key)?.value }
  has(key: K): boolean { return this.live(key) !== undefined }
  delete(key: K): boolean { const present = this.live(key) !== undefined; this.entries.delete(key); return present }
}
`

/** Development observation only. Behavioral/type acceptance belongs to the
 * separate Docker Validator; this small runner needs no compiler dependency. */
export function createDockerTTLDevelopmentRunner(): string {
  return `import assert from 'node:assert/strict'
const files=JSON.parse(process.env.MINICODE_CODING_FILES??'{}')
const source=files['src/ttl-cache.ts']
assert.equal(typeof source,'string')
assert.ok(Buffer.byteLength(source)>0&&Buffer.byteLength(source)<=65536)
assert.match(source,/export\\s+class\\s+TTLCache\\s*</)
process.stdout.write(JSON.stringify({kind:'DEVELOPMENT_SOURCE_CHECK_ONLY',behavioralAcceptance:false,bytes:Buffer.byteLength(source)})+'\\n')
`
}

export function createTTLRunner(typescriptModuleUri: string, sealedLibraries = false): string {
  return `import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import ts${sealedLibraries ? ', { libraries }' : ''} from ${JSON.stringify(typescriptModuleUri)}
const sourcePath=path.resolve('src/ttl-cache.ts')
const source=process.env.MINICODE_CODING_FILES ? JSON.parse(process.env.MINICODE_CODING_FILES)['src/ttl-cache.ts'] : fs.readFileSync(sourcePath,'utf8')
assert.equal(typeof source,'string')
const options={strict:true,noEmit:true,types:[],target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
const host=ts.createCompilerHost(options), original=host.getSourceFile.bind(host)
${sealedLibraries ? `const libraryRoot=path.resolve('fixed-typescript-libraries')
host.getDefaultLibFileName=()=>path.join(libraryRoot,'lib.es2022.full.d.ts')
host.getDefaultLibLocation=()=>libraryRoot
const libraryName=name=>path.dirname(path.resolve(name))===libraryRoot && Object.hasOwn(libraries,path.basename(name)) ? path.basename(name) : undefined
host.fileExists=name=>libraryName(name)!==undefined
host.readFile=name=>libraryName(name) ? libraries[libraryName(name)] : undefined
host.directoryExists=name=>path.resolve(name)===libraryRoot
host.getDirectories=()=>[]
host.getSourceFile=(name,version)=>libraryName(name) ? ts.createSourceFile(name,libraries[libraryName(name)],version,true) : undefined
const sealedOriginal=host.getSourceFile.bind(host)` : 'const sealedOriginal=original'}
host.getSourceFile=(name,version,onError,create)=>path.resolve(name)===sourcePath ? ts.createSourceFile(name,source,version,true) : sealedOriginal(name,version,onError,create)
const typeProbe=path.resolve('type-probe.ts')
const sourceWithProbe=source+'\\nconst __typed: TTLCache<string, number> = new TTLCache<string, number>(()=>0); __typed.set("x",1,1); const __got: number | undefined = __typed.get("x"); const __has: boolean = __typed.has("x"); const __deleted: boolean = __typed.delete("x");\\n// @ts-expect-error wrong value type\\n__typed.set("x","not a number",1);\\n// @ts-expect-error wrong key type\\n__typed.get(123);\\n'
const probeOriginal=host.getSourceFile.bind(host)
host.getSourceFile=(name,version,onError,create)=>path.resolve(name)===typeProbe ? ts.createSourceFile(name,sourceWithProbe,version,true) : probeOriginal(name,version,onError,create)
const diagnostics=ts.getPreEmitDiagnostics(ts.createProgram([typeProbe],options,host))
assert.equal(diagnostics.length,0,diagnostics.map(item=>ts.flattenDiagnosticMessageText(item.messageText,'\\n')).join('\\n'))
const compiled=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}})
const exports={}; new Function('exports',compiled.outputText)(exports)
const {TTLCache}=exports, results=[]
function check(name,body){try{body();results.push({name,pass:true})}catch{results.push({name,pass:false})}}
check('missing',()=>{const cache=new TTLCache(()=>0);assert.equal(cache.get('x'),undefined);assert.equal(cache.has('x'),false);assert.equal(cache.delete('x'),false)})
check('live and exact expiry',()=>{let now=10;const cache=new TTLCache(()=>now);cache.set('x',7,5);now=14;assert.equal(cache.get('x'),7);assert.equal(cache.has('x'),true);now=15;assert.equal(cache.get('x'),undefined);assert.equal(cache.has('x'),false)})
check('replacement resets ttl',()=>{let now=0;const cache=new TTLCache(()=>now);cache.set('x',1,3);now=2;cache.set('x',2,5);now=3;assert.equal(cache.get('x'),2);now=7;assert.equal(cache.has('x'),false)})
check('independent keys',()=>{const cache=new TTLCache(()=>0);const key={};cache.set(key,9,1);cache.set('other',8,1);assert.equal(cache.get(key),9);assert.equal(cache.get('other'),8)})
check('stored undefined exists',()=>{const cache=new TTLCache(()=>0);cache.set('x',undefined,1);assert.equal(cache.get('x'),undefined);assert.equal(cache.has('x'),true);assert.equal(cache.delete('x'),true);assert.equal(cache.delete('x'),false)})
check('expired delete returns false',()=>{let now=0;const cache=new TTLCache(()=>now);cache.set('x',1,1);now=1;assert.equal(cache.delete('x'),false)})
check('invalid ttl preserves value',()=>{const cache=new TTLCache(()=>0);cache.set('x',7,10);for(const ttl of [0,-1,NaN,Infinity,-Infinity]){assert.throws(()=>cache.set('x',9,ttl),RangeError);assert.equal(cache.get('x'),7)}})
check('fractional ttl',()=>{let now=0;const cache=new TTLCache(()=>now);cache.set('x',1,0.5);now=0.49;assert.equal(cache.has('x'),true);now=0.5;assert.equal(cache.has('x'),false)})
check('invalid clock and overflow',()=>{let now=0;const cache=new TTLCache(()=>now);cache.set('x',7,10);now=Infinity;assert.throws(()=>cache.set('x',9,1),RangeError);now=0;assert.equal(cache.get('x'),7);now=Number.MAX_VALUE;assert.throws(()=>cache.set('y',1,Number.MAX_VALUE),RangeError)})
check('default clock',()=>{const original=Date.now;try{let now=100;Date.now=()=>now;const cache=new TTLCache();cache.set('x',1,2);now=102;assert.equal(cache.has('x'),false)}finally{Date.now=original}})
console.log(JSON.stringify({typecheck:'PASS',passed:results.filter(item=>item.pass).length,failed:results.filter(item=>!item.pass).length,results}))
if(results.some(item=>!item.pass))process.exitCode=1
`
}
