/**
 * Generic TypeScript/Node.js independent validator (P1-2B, fixed).
 *
 * Security invariant preserved: the TRUSTED control side independently compiles and
 * behaviorally verifies a candidate against a control-owned test manifest. The
 * candidate's own stdout / exit code / PASS strings are NEVER accepted as the verdict.
 *
 * Fixes over the prototype: exact file-set match, deep-frozen immutable contract and
 * candidate snapshot, testDigest binding the full test assets + compile + execute +
 * behavior cases, rejection of empty tests, Windows path normalization / alias /
 * asset-conflict checks, and a structured control-side behavior result.
 */
import { createHash } from 'node:crypto'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { candidateContentSha, validateTrialProjectPaths } from './real-model-coding-trial-v1.js'
import { z } from 'zod'

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const deepFreeze = <T>(value: T): Readonly<T> => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}

export type GenericTSValidatorSpec = Readonly<{
  candidateFiles: readonly string[]
  trustedTestAssets: Readonly<Record<string, string>>
  compile: Readonly<{ program: string; args: readonly string[] }>
  execute: Readonly<{ program: string; args: readonly string[] }>
  expectedBehavior: Readonly<{ cases: readonly { name: string; expected: string }[] }>
}>

export type GenericTSVerdict = Readonly<{
  verdict: 'PASS' | 'FAIL'
  compileOk: boolean
  executed: boolean
  exitStatus: number | null
  behavior: Readonly<Record<string, string>> // control-side structured result, not candidate stdout
  candidateDigest: string
  testDigest: string
  failures: readonly string[]
}>

export function prepareGenericTSValidatorAssets(spec: GenericTSValidatorSpec) {
  if (!spec.candidateFiles.length) throw new Error('GENERIC_TS_CANDIDATE_FILES_EMPTY')
  if (!spec.expectedBehavior.cases.length) throw new Error('GENERIC_TS_TEST_CASES_EMPTY')
  const candidateFiles = validateTrialProjectPaths(spec.candidateFiles, Object.keys(spec.trustedTestAssets))
  for (const asset of Object.values(spec.trustedTestAssets)) {
    if (typeof asset !== 'string' || !asset.length) throw new Error('GENERIC_TS_TEST_ASSET_REJECTED')
  }
  const contract = deepFreeze({
    protocol: 'causetrail-generic-ts-validator-v1' as const,
    candidateFiles: Object.freeze([...candidateFiles]),
    trustedTestManifest: Object.freeze(Object.fromEntries(Object.entries(spec.trustedTestAssets).map(([k, v]) => [k, sha256(v)]))),
    compile: Object.freeze({ program: spec.compile.program, args: Object.freeze([...spec.compile.args]) }),
    execute: Object.freeze({ program: spec.execute.program, args: Object.freeze([...spec.execute.args]) }),
    expectedBehavior: Object.freeze(spec.expectedBehavior.cases.map(c => Object.freeze({ name: c.name, expected: c.expected }))),
    candidateIsolation: 'CONTROL_OWNED_EVALUATION_DOMAIN' as const,
    formalAcceptance: 'NOT_VERIFIED' as const,
    liveEnabled: false as const,
  })
  const testDigest = sha256(JSON.stringify({ assets: contract.trustedTestManifest, compile: contract.compile, execute: contract.execute, behavior: contract.expectedBehavior }))
  return Object.freeze({ contract, assetDigest: sha256(JSON.stringify(contract)), testDigest })
}

/** Control-side compile + structured behavior result. The candidate never provides it. */
export type GenericTSEvaluator = Readonly<{
  compile: (files: Readonly<Record<string, string>>, contract: Readonly<Record<string, unknown>>) => Readonly<{ ok: boolean; detail: string }>
  execute: (files: Readonly<Record<string, string>>, contract: Readonly<Record<string, unknown>>) => Readonly<{ exitStatus: number; behavior: Readonly<Record<string, string>> }>
}>

export function evaluateGenericTSCandidate(
  candidateFiles: Readonly<Record<string, string>>, spec: GenericTSValidatorSpec, evaluator: GenericTSEvaluator,
): GenericTSVerdict {
  const assets = prepareGenericTSValidatorAssets(spec)
  // exact file-set match: extra or missing files are rejected
  const expected = assets.contract.candidateFiles
  const actual = validateTrialProjectPaths(Object.keys(candidateFiles))
  if (actual.length !== expected.length || !expected.every(f => actual.includes(f)) || !actual.every(f => expected.includes(f))) {
    const extra = actual.filter(f => !expected.includes(f))
    const missing = expected.filter(f => !actual.includes(f))
    return Object.freeze({ verdict: 'FAIL', compileOk: false, executed: false, exitStatus: null,
      behavior: Object.freeze({}), candidateDigest: '', testDigest: assets.testDigest,
      failures: Object.freeze([...(extra.map(f => `EXTRA_FILE:${f}`)), ...(missing.map(f => `MISSING_FILE:${f}`))]) })
  }
  // immutable candidate snapshot
  const snapshot = deepFreeze(Object.fromEntries(expected.map(f => [f, candidateFiles[f]])))
  for (const f of expected) {
    if (typeof snapshot[f] !== 'string') return Object.freeze({ verdict: 'FAIL', compileOk: false, executed: false, exitStatus: null,
      behavior: Object.freeze({}), candidateDigest: '', testDigest: assets.testDigest, failures: Object.freeze([`INVALID_FILE_CONTENT:${f}`]) })
  }
  const candidateDigest = candidateContentSha('', snapshot)
  const compiled = evaluator.compile(snapshot, assets.contract as Readonly<Record<string, unknown>>)
  if (!compiled.ok) return Object.freeze({ verdict: 'FAIL', compileOk: false, executed: false, exitStatus: null,
    behavior: Object.freeze({}), candidateDigest, testDigest: assets.testDigest, failures: Object.freeze(['COMPILE_FAILED']) })
  const run = evaluator.execute(snapshot, assets.contract as Readonly<Record<string, unknown>>)
  const failures: string[] = []
  if (run.exitStatus !== 0) failures.push(`EXIT_STATUS:${run.exitStatus}`)
  for (const c of assets.contract.expectedBehavior) {
    if (run.behavior[c.name] !== c.expected) failures.push(`BEHAVIOR:${c.name}`)
  }
  const verdict = run.exitStatus === 0 && failures.length === 0 ? 'PASS' : 'FAIL'
  return Object.freeze({ verdict, compileOk: true, executed: true, exitStatus: run.exitStatus,
    behavior: deepFreeze({ ...run.behavior }), candidateDigest, testDigest: assets.testDigest, failures: Object.freeze([...failures]) })
}

const primitive = z.union([z.string().max(1024), z.number().finite(), z.boolean(), z.null()])
export const genericTSProjectSchema = z.object({
  protocol: z.literal('causetrail-generic-ts-validator-v1'),
  entry: z.string(),
  exportName: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/),
  cases: z.array(z.object({ name: z.string().min(1).max(80), args: z.array(primitive).max(8), expected: primitive }).strict()).min(1).max(16),
}).strict()
export type GenericTSProject = z.infer<typeof genericTSProjectSchema>

export function createGenericTSDevelopmentRunner(manifest: readonly string[]) {
  const files = validateTrialProjectPaths(manifest, ['check.mjs'])
  return [
    "import assert from 'node:assert/strict'",
    "const files=JSON.parse(process.env.MINICODE_CODING_FILES??'{}')",
    'const names=' + JSON.stringify([...files, 'check.mjs'].sort()),
    'assert.deepEqual(Object.keys(files).sort(),names)',
    'for(const name of names)assert.ok(typeof files[name]===\'string\'&&Buffer.byteLength(files[name])<=65536)',
    "process.stdout.write('{\"kind\":\"DEVELOPMENT_SOURCE_CHECK_ONLY\",\"behavioralAcceptance\":false}\\n')",
    '',
  ].join('\n')
}

const compileRunner = [
  "import ts,{libraries} from './trusted/ttl-compiler.mjs'",
  "import fs from 'node:fs'",
  "import path from 'node:path'",
  "import assert from 'node:assert/strict'",
  "import {createHash} from 'node:crypto'",
  "const hash=value=>createHash('sha256').update(value).digest('hex')",
  "const request=JSON.parse(fs.readFileSync('validator-challenge.json','utf8'))",
  "assert.equal(request.protocol,'causetrail-generic-ts-compile-v1')",
  "const files=Object.fromEntries(request.files.map(file=>[file,fs.readFileSync(file,'utf8')]))",
  "assert.equal(hash(JSON.stringify(Object.keys(files).sort().map(file=>[file,files[file]]))),request.candidateSha256)",
  "const base='/causetrail-project', lib='/causetrail-libraries'",
  "const absolute=file=>path.posix.join(base,file)",
  "const options={strict:true,noEmit:true,types:[],target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,moduleResolution:ts.ModuleResolutionKind.Node10}",
  "const texts=new Map([...Object.entries(libraries).map(([name,text])=>[path.posix.join(lib,name),text]),...Object.entries(files).map(([name,text])=>[absolute(name),text])])",
  "const host=ts.createCompilerHost(options)",
  "host.getCurrentDirectory=()=>base;host.getDefaultLibFileName=()=>lib+'/lib.es2022.d.ts';host.getDefaultLibLocation=()=>lib",
  "host.fileExists=file=>texts.has(file);host.readFile=file=>texts.get(file)",
  "host.directoryExists=directory=>[...texts.keys()].some(file=>file.startsWith(directory+'/'));host.getDirectories=()=>[]",
  "host.getSourceFile=(file,version)=>texts.has(file)?ts.createSourceFile(file,texts.get(file),version,true):undefined",
  "const program=ts.createProgram(request.files.map(absolute),options,host), checker=program.getTypeChecker()",
  "const diagnostics=ts.getPreEmitDiagnostics(program)",
  "assert.equal(diagnostics.length,0,diagnostics.map(x=>ts.flattenDiagnosticMessageText(x.messageText,' ')).join('\\n'))",
  "const K=ts.SyntaxKind",
  "const permitted=new Set(['SourceFile','EndOfFileToken','ImportDeclaration','ImportClause','NamedImports','ImportSpecifier','ExportKeyword','FunctionDeclaration','Parameter','Block','ReturnStatement','IfStatement','ConditionalExpression','QuestionToken','ColonToken','ParenthesizedExpression','Identifier','NumberKeyword','StringKeyword','BooleanKeyword','NullKeyword','LiteralType','UnionType','NumericLiteral','StringLiteral','TrueKeyword','FalseKeyword','BinaryExpression','PrefixUnaryExpression','CallExpression','FirstStatement','VariableDeclarationList','VariableDeclaration','PlusToken','MinusToken','AsteriskToken','SlashToken','PercentToken','LessThanToken','LessThanEqualsToken','GreaterThanToken','GreaterThanEqualsToken','EqualsEqualsEqualsToken','ExclamationEqualsEqualsToken','AmpersandAmpersandToken','BarBarToken','QuestionQuestionToken'].map(name=>K[name]))",
  "const visit=node=>{",
  " assert.ok(permitted.has(node.kind),'GENERIC_TS_CAPABILITY:'+K[node.kind])",
  " if(ts.isImportDeclaration(node)){const id=node.moduleSpecifier.text;assert.ok(node.importClause?.namedBindings&&ts.isNamedImports(node.importClause.namedBindings)&&!node.importClause.name&&/^\\.\\/[A-Za-z0-9_/-]+$/.test(id)&&texts.has(path.posix.resolve(path.posix.dirname(node.getSourceFile().fileName),id+'.ts')),'GENERIC_TS_IMPORT_REJECTED')}",
  " if(ts.isIdentifier(node)){const symbol=checker.getSymbolAtLocation(node);assert.ok(symbol?.declarations?.length&&symbol.declarations.every(decl=>decl.getSourceFile().fileName.startsWith(base+'/')),'GENERIC_TS_GLOBAL_REJECTED')}",
  " if(ts.isCallExpression(node))assert.ok(ts.isIdentifier(node.expression)&&!node.questionDotToken,'GENERIC_TS_CALL_REJECTED')",
  " if(ts.isVariableDeclarationList(node))assert.ok(node.flags&ts.NodeFlags.Const,'GENERIC_TS_VARIABLE_REJECTED')",
  " if(ts.isPrefixUnaryExpression(node))assert.ok([K.PlusToken,K.MinusToken,K.ExclamationToken].includes(node.operator),'GENERIC_TS_UNARY_REJECTED')",
  " ts.forEachChild(node,visit)",
  "}",
  "const modules={}",
  "for(const file of request.files){const tree=program.getSourceFile(absolute(file));assert.ok(!tree.commentDirectives?.length&&!tree.checkJsDirective&&!tree.referencedFiles.length&&!tree.typeReferenceDirectives.length&&!tree.libReferenceDirectives.length,'GENERIC_TS_DIRECTIVE_REJECTED');visit(tree);modules[file]=ts.transpileModule(files[file],{compilerOptions:options}).outputText}",
  "const compiled=JSON.stringify(modules)",
  "console.log(JSON.stringify({protocol:'causetrail-generic-ts-compiled-v1',nonce:request.nonce,candidateSha256:request.candidateSha256,compiled,compiledSha256:hash(compiled)}))",
  '',
].join('\n')

const candidateAdapter = [
  "import fs from 'node:fs'",
  "import path from 'node:path'",
  "import assert from 'node:assert/strict'",
  "const request=JSON.parse(fs.readFileSync(0,'utf8'))",
  "const modules=JSON.parse(request.compiled), cache=new Map()",
  "function load(name){",
  " assert.ok(Object.hasOwn(modules,name),'GENERIC_TS_MODULE_REJECTED')",
  " if(cache.has(name))return cache.get(name)",
  " const exports=Object.create(null);cache.set(name,exports)",
  " new Function('exports','require',modules[name])(exports,id=>load(path.posix.normalize(path.posix.join(path.posix.dirname(name),id+'.ts'))))",
  " return exports",
  "}",
  "const invoke=load(request.entry)[request.exportName];assert.equal(typeof invoke,'function')",
  "const observations=request.cases.map(({name,args})=>{const value=invoke(...args);assert.ok(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value));return {name,value}})",
  "process.stdout.write(JSON.stringify({protocol:'causetrail-generic-ts-observations-v1',nonce:request.nonce,observations})+'\\n')",
  '',
].join('\n')

const candidateWorker = [
  "import fs from 'node:fs'",
  "import assert from 'node:assert/strict'",
  "import {spawnSync} from 'node:child_process'",
  "const input=fs.readFileSync('validator-candidate-input.json','utf8')",
  "assert.ok(Buffer.byteLength(input)<=131072)",
  "const result=spawnSync(process.execPath,['generic-candidate-adapter.mjs'],{input,encoding:'utf8',env:{},timeout:5000,maxBuffer:131072})",
  "assert.equal(result.error,undefined);assert.equal(result.signal,null);assert.equal(result.status,0);assert.equal(result.stderr,'')",
  "process.stdout.write(result.stdout)",
  '',
].join('\n')

export function prepareDockerGenericTSValidatorAssets(compiler: string, manifest: readonly string[], input: GenericTSProject) {
  const candidateFiles = validateTrialProjectPaths(manifest, ['check.mjs', 'validator-challenge.json', 'causetrail-trusted-validator'])
  const project = genericTSProjectSchema.parse(input)
  if (!compiler || Buffer.byteLength(compiler) > 16 * 1024 * 1024 || compiler.includes('\0')
    || !candidateFiles.length || candidateFiles.some(file => !/^src\/[A-Za-z0-9_/-]+\.ts$/.test(file))
    || !candidateFiles.includes(project.entry) || new Set(project.cases.map(item => item.name)).size !== project.cases.length) {
    throw new Error('GENERIC_TS_VALIDATOR_CONTRACT_REJECTED')
  }
  const files = Object.entries({ 'trusted/ttl-compiler.mjs': compiler, 'generic-compile.mjs': compileRunner,
    'generic-candidate-worker.mjs': candidateWorker, 'generic-candidate-adapter.mjs': candidateAdapter })
    .map(([path, content]) => ({ path, bytes: Buffer.byteLength(content), sha256: sha256(content) }))
  const contract = deepFreeze({ protocol: 'causetrail-docker-generic-ts-validator-assets-v1' as const, files,
    candidateFiles, project, compilerInvocation: '/workspace/causetrail-trusted-validator/generic-compile.mjs',
    candidateInvocation: 'generic-candidate-worker.mjs', candidateIsolation: 'SEPARATE_DOCKER_CONTAINERS' as const })
  return Object.freeze({ compileRunner, candidateWorker, candidateAdapter, contract, testManifestDigest: sha256Canonical(contract) })
}

export function inspectDockerGenericTSCompileOutput(stdout: string, nonce: string, candidateSha256: string) {
  if (Buffer.byteLength(stdout) > 262144) throw new Error('GENERIC_TS_COMPILE_OUTPUT_LIMIT')
  const value = z.object({ protocol: z.literal('causetrail-generic-ts-compiled-v1'), nonce: z.literal(nonce),
    candidateSha256: z.literal(candidateSha256), compiled: z.string().min(1), compiledSha256: z.string() }).strict().parse(JSON.parse(stdout))
  if (Buffer.byteLength(value.compiled) > 65536 || sha256(value.compiled) !== value.compiledSha256) {
    throw new Error('GENERIC_TS_COMPILE_OUTPUT_REJECTED')
  }
  return value
}

export function evaluateDockerGenericTSBehaviorOutput(stdout: string, nonce: string, project: GenericTSProject) {
  if (Buffer.byteLength(stdout) > 131072) throw new Error('GENERIC_TS_OBSERVATION_LIMIT')
  const expected = { protocol: 'causetrail-generic-ts-observations-v1', nonce,
    observations: project.cases.map(item => ({ name: item.name, value: item.expected })) }
  if (sha256Canonical(JSON.parse(stdout)) !== sha256Canonical(expected)) throw new Error('GENERIC_TS_BEHAVIOR_REJECTED')
  return Object.freeze({ observationsSha256: sha256(stdout), checks: project.cases.length })
}
