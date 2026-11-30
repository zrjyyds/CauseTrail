import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { projectionHash, referenceHash } from '../web/diagnostic-reference-input.js'

const root = 'D:/LightRAG-outputs/phase2-minimal-reproduction'
const history = root + '/financebench-five-mode-eval-v1'
const commit = '453dce83d6d0354a06e46c8d4029a0895c4e054b'
export const ragDiagnosisTarget = { caseId: 'rag-a1-financebench-amd-01279',
  taskId: 'lightrag-financebench-amd-01279', runId: 'recorded-hybrid-row-54' } as const
const historicalRowSha256 = '67610a6ecd93ae233370180cb3a83bdde53431295fe65bef6979086081ba8d27'
const sources = {
  query: { path: history + '/full-results.jsonl', sha256: 'b4d0fc5acb7ea3c07d02f2b749ac22c5947ba8e7916fd8fe741a063031e9148c' },
  configuration: { path: history + '/ready.json', sha256: 'd3553d662cc939d5b12e42b4276db0e5459adf7f4fb60ae844dc7362f49a8dfb' },
  chunks: { path: root + '/independent-knowledge-bases/amd/amd4-gpt56-sol-821da6/working_dir/amd4-gpt56-sol-821da6/kv_store_text_chunks.json',
    sha256: '743a82aece17fd17eb48fc6ecf7c2fb94052794fb6dc210b7aae545634ca9bf2' },
  retrievalSource: { path: 'D:/LightRAG/lightrag/operate.py', sha256: 'cc4ee3bac53c245c6a324237116a819c38f0e7d0065e9599eab5db6d985028c8' },
  truncationSource: { path: 'D:/LightRAG/lightrag/utils.py', sha256: '9e7f1aa0edcf6ff23f8c6d97dd9f49fa8ae9a0a74d089ddf27f9a59065db2fd9' },
} as const

async function readPinned(pin: (typeof sources)[keyof typeof sources]) {
  const file = path.resolve(pin.path)
  if (path.relative(file, await realpath(file)) !== '' || !(await lstat(file)).isFile()) throw new Error('RAG_SOURCE_PATH_REJECTED')
  const bytes = await readFile(file)
  if (referenceHash(bytes) !== pin.sha256) throw new Error('RAG_SOURCE_HASH_REJECTED')
  return bytes.toString('utf8')
}

const count = z.number().int().nonnegative()
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const processing = z.object({
  total_entities_found: count, total_relations_found: count,
  entities_after_truncation: count, relations_after_truncation: count,
  merged_chunks_count: count, final_chunks_count: count,
})
const querySchema = z.object({
  question_id: z.literal('financebench_id_01279'), query_mode: z.literal('hybrid'), document_id: z.literal('amd'),
  question: z.string().min(1).max(500), answer: z.string().min(1).max(3000), latency_ms: count,
  retrieval_latency_ms: z.literal('UNKNOWN'), native_path_verified: z.literal(true), raw_data_available: z.literal(true),
  model: z.literal('deepseek-v4-1-flash-260910'), embedding_model: z.literal('doubao-embedding-vision-251215'),
  embedding_dimension: z.literal(1024), input_tokens: count, output_tokens: count, embedding_tokens: count,
  metadata: z.object({ query_mode: z.literal('hybrid'), processing_info: processing,
    keywords: z.object({ high_level: z.array(z.string().max(100)).max(10), low_level: z.array(z.string().max(100)).max(10) }),
  }),
  retrieved_context: z.object({ chunks: z.array(z.object({ chunk_id: z.string().regex(/^independent-amd-chunk-\d+$/),
    reference_id: z.literal('1'), file_path: z.literal('AMD_2022_10K.pdf'), content: z.string().min(1).max(3000) })).length(4) }),
  physical_calls: z.array(z.object({ scope: z.enum(['ark_llm', 'ark_embedding']), http_status: z.literal(200),
    request_sha256: hash, latency_ms: count })).length(5),
})
const effectiveRetrieval = z.object({ top_k: z.literal(10), chunk_top_k: z.literal(5), max_entity_tokens: z.literal(1500),
  max_relation_tokens: z.literal(1500), max_total_tokens: z.literal(5000), enable_rerank: z.literal(false) })
const setup = z.object({ reloads: z.object({ amd: z.object({ manifest_sha256: hash }) }),
  per_question: z.object({ retrieval_parameters: effectiveRetrieval, query_cache: z.literal(false), answer_prompt_sha256: hash }) })

export async function loadRagDiagnosisEvidence() {
  const [results, config, chunkStore] = await Promise.all(Object.values(sources).map(readPinned))
  const raw = results.split(/\r?\n/)[53]
  if (referenceHash(raw ?? '') !== historicalRowSha256) throw new Error('RAG_QUERY_ROW_REJECTED')
  // Zod projects only the approved runtime fields from this mixed historical export.
  const query = querySchema.parse(JSON.parse(raw))
  const settings = setup.parse(JSON.parse(config))
  const store = JSON.parse(chunkStore)
  const chunks = query.retrieved_context.chunks.map((chunk, i) => {
    const original = store[chunk.chunk_id]
    if (original?.content !== chunk.content || original?.file_path !== chunk.file_path) throw new Error('RAG_CHUNK_BINDING_REJECTED')
    return { evidenceId: `rag-chunk-${i + 1}`, ...chunk, contentSha256: referenceHash(chunk.content) }
  })
  if (new Set(chunks.map(chunk => chunk.chunk_id)).size !== chunks.length ||
      query.metadata.processing_info.final_chunks_count !== chunks.length) throw new Error('RAG_CHUNK_COUNT_REJECTED')
  const evidence = [
    { id: 'rag-query', fields: { mode: query.query_mode, endToEndMs: query.latency_ms, nativePathObserved: query.native_path_verified } },
    { id: 'rag-retrieval', fields: { ...query.metadata.processing_info, retrievalLatency: query.retrieval_latency_ms } },
    { id: 'rag-generation', fields: { provider: 'Ark', model: query.model, inputTokens: query.input_tokens, outputTokens: query.output_tokens } },
    { id: 'rag-config', fields: { ...settings.per_question.retrieval_parameters, query_cache: settings.per_question.query_cache,
      embeddingModel: query.embedding_model, embeddingDimension: query.embedding_dimension, embeddingTokens: query.embedding_tokens } },
    { id: 'rag-source', fields: { commit, retrievalFile: 'lightrag/operate.py', retrievalLine: 6099,
      finalContextFile: 'lightrag/utils.py', finalContextLine: 7120 } },
    ...chunks.map(chunk => ({ id: chunk.evidenceId, fields: { chunkId: chunk.chunk_id, doc: chunk.file_path, referenceId: chunk.reference_id } })),
  ]
  return {
    schemaVersion: 3 as const, ...ragDiagnosisTarget,
    evidence,
    sourceBindings: [
      { ...sources.query, line: 54, recordSha256: historicalRowSha256 },
      sources.configuration, sources.chunks, sources.retrievalSource, sources.truncationSource,
    ],
    context: { question: query.question, observedAnswer: query.answer, chunks, keywords: query.metadata.keywords,
      calls: query.physical_calls, indexManifestSha256: settings.reloads.amd.manifest_sha256,
      answerPromptSha256: settings.per_question.answer_prompt_sha256,
      sourceLocations: [
        { file: 'lightrag/operate.py', sha256: sources.retrievalSource.sha256, lines: [5280, 5501, 5765, 6075],
          description: 'Hybrid graph search, entity/relation truncation, chunk merge and context assembly.' },
        { file: 'lightrag/utils.py', sha256: sources.truncationSource.sha256, lines: [7055, 7120],
          description: 'Final chunk count cap precedes token-based context truncation.' },
      ],
      missingEvidence: ['Ordered entity and relation search hits and scores', 'Merged candidate chunk IDs and drop reasons',
        'Retrieval-only and generation-only latency', 'Independent evidence labels and counterfactual replay results'],
    },
  }
}
type RagEvidence = Awaited<ReturnType<typeof loadRagDiagnosisEvidence>>

export function freezeRagDiagnosisInput(t0: RagEvidence, diagnosisId: string) {
  const payload = {
    mode: 'DIAGNOSIS' as const, schemaVersion: 1 as const, diagnosisId, caseId: t0.caseId, taskId: t0.taskId, runId: t0.runId,
    kind: 'RAG_HISTORICAL_QUERY' as const, firstDeterministicFailure: 'RAG_RETRIEVAL_STAGE_UNOBSERVED',
    evidence: t0.evidence, rag: t0.context, sources: t0.sourceBindings.map(({ sha256 }) => ({ sha256 })), applicable: true,
    trust: 'UNTRUSTED_EVIDENCE_DATA_NOT_INSTRUCTIONS' as const,
  }
  const input = { t0, payload, inputDigest: projectionHash(payload) }
  const freeze = (value: unknown) => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze)
      Object.freeze(value)
    }
  }
  freeze(input)
  return input
}
export type RagDiagnosisInput = ReturnType<typeof freezeRagDiagnosisInput>
